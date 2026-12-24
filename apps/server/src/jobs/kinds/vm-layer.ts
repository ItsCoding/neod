import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import {
	createRealVm,
	MergeRefused,
	OwnerStep,
	overlayName,
	POOL_DIRS,
	type VolumeClaim,
} from "@neo/host";
import {
	type JobKind,
	type LayerCause,
	type LayerResult,
	NeoError,
} from "@neo/shared";
import {
	cutMessage,
	END_FILE,
	LAYER_KIND,
	type LayerState,
	RENEW_FILE,
	readText,
	STOP_SECONDS,
	VmLayerParams,
	wordsOf,
	writeLayerState,
} from "../../agent/layer-files.js";
import type { AgentVm } from "../../agent/safe-write.js";
import { openMachine } from "../../agent/vm-ops.js";
import { unitLocks, type VolumeLocks } from "../../agent/volume-locks.js";
import { nextLookMs } from "../../backups/overlay-watch.js";
import { defineJob } from "../service.js";

// The kind a second box runs as the unit that keeps a machine's backup layer (`vm.layer.*` of the agent): it makes the disk-only
// external snapshot, watches it while box 1 reads the frozen disks, and merges it back. The layer is libvirt's, made and merged by the
// driver's own `beginBackupSnapshot` and `endBackupSnapshot`, under the volume locks and the look at every kept definition, as the
// agent does them. It goes on when the connection to box 1 does not: box 1 renews a lease, and without that the unit merges by itself.
//
// It ends on box 1's word (`asked`), 5 minutes without a renewal or 48 h of holding (`lease`), too little room (`room`) or a stop of
// the unit (`stopped`). The cause is written before the merge starts: box 1 keeps a backup only for a merge it asked for, because
// the frozen disk was written to in every other case. It only ever measures with a clock that the wall clock cannot move.
//
// A held layer is merged on a full disk too: nothing that is decided or merged waits for a file of this unit to be written, and a
// size that cannot be read is assumed the worst. Only the making of a layer asks for the pool's strict listing (`volumes`), which
// libvirt refuses while a clone or a transfer runs in the pool: a layer made then would be a file the pool does not know. While a
// layer is held, when such a copy fills the disk, nothing depends on it.
//
// A merge that failed is tried again, unless no later try can do it. After a stop (the box may be shutting down, and libvirt with
// it) nothing new is started after a minute; a merge that runs is waited for.
//
// In the mode "merge" it only merges a layer an earlier unit (or an earlier release) left behind. Such a unit needs a little room
// to start (its parameters and progress are files): on a disk that takes no write at all the left-over waits for room.

export const LEASE_MS = 5 * 60_000;
export const MAX_HELD_MS = 48 * 3_600_000;
const GIB = 2 ** 30;
/** Free room that stays on top of what merging every backup layer of the pool needs. */
const FLOOR_BYTES = GIB;
const LOOK_MS = 15_000;
/** How often the box's requests (the files of the job folder) are looked at. */
const TICK_MS = 1_000;
/** How long the layer waits for a disk another operation has, to make it and to merge it. */
const BEGIN_BUSY_MS = 60_000;
const MERGE_BUSY_MS = 30 * 60_000;
const BUSY_STEP_MS = 2_000;
/** The pause before a merge that failed is tried again. */
const MERGE_AGAIN_MS = 30_000;
/** How long after a stop a try or a wait for a busy disk may still start. */
const STOP_GRACE_MS = 60_000;
const MARKER = ".neo-bk-";
const POOL_BUSY =
	"The machine storage of this computer could not be refreshed (is another copy running?), so no layer was made. Try again when it is done";

const UNSIZED =
	"The room in the machine storage could not be looked at on this computer; no layer was made";
const UNWRITTEN =
	"This computer could not write the layer's state (is its disk full?)";
const NO_FREE =
	"The free room of the disk that holds the VM pool could not be read, so the machine's disks were merged";

export interface KeeperClock {
	/** Milliseconds that only ever go on. */
	now(): number;
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: KeeperClock = {
	now: () => performance.now(),
	sleep: (ms, signal) =>
		new Promise((done) => {
			const over = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", over);
				done();
			};
			const timer = setTimeout(over, ms);
			if (signal?.aborted) over();
			else signal?.addEventListener("abort", over);
		}),
};

export interface VmLayerDeps {
	vm: AgentVm;
	locks: VolumeLocks;
	/** Free bytes of the file system that holds the machine pool. */
	freeBytes(): Promise<number>;
	clock?: KeeperClock;
	/** Tests only: how the state file is written (a full disk). */
	write?: typeof writeLayerState;
	/** Tests only: points of the start where a unit is held or cut. */
	point?(at: "intent" | "locks" | "snapshot"): Promise<void>;
}

/** Says how the layer ended when it was not the plain way; merged with what the merge says. */
type End = { cause: LayerCause; message?: string };

/** A refusal that passes by itself once the other copy is done: the run may be asked for again. */
class PoolBusy extends NeoError {
	constructor() {
		super("CONFLICT", POOL_BUSY);
	}
}

const gib = (bytes: number): string => (bytes / GIB).toFixed(1);
const tooFull = (free: number, layers: number): string =>
	`The disk that holds the VM pool got too full while the machine was being backed up (${gib(free)} GiB free, ${gib(layers)} GiB written meanwhile)`;
const sentences = (...parts: string[]): string =>
	cutMessage(parts.filter(Boolean).join(". "));

export async function keepLayer(
	params: VmLayerParams,
	dir: string,
	deps: VmLayerDeps,
	signal: AbortSignal,
	log: (line: string) => void,
): Promise<LayerState> {
	const { vm, locks } = deps;
	const clock = deps.clock ?? systemClock;
	const { run, name, uuid, targets } = params;
	let state: LayerState = {
		phase: "starting",
		cause: null,
		result: null,
		disks: null,
		overlayBytes: 0,
		freeBytes: 0,
		message: "",
		ownerStep: "",
	};

	/** A line for the unit's log, which a full disk may not take either. */
	const say = (line: string): void => {
		try {
			log(line);
		} catch {}
	};

	let unwritten = false;
	/** False when the file could not be written: what the unit holds in memory counts, and it goes on. */
	const save = (change: Partial<LayerState>, durable = true): boolean => {
		state = { ...state, ...change };
		try {
			(deps.write ?? writeLayerState)(dir, state, durable);
			unwritten = false;
		} catch (error) {
			if (!unwritten)
				say(
					`the layer's state could not be written (${(error as NodeJS.ErrnoException).code ?? "?"})`,
				);
			unwritten = true;
		}
		return !unwritten;
	};

	let stoppedAt = signal.aborted ? clock.now() : null;
	signal.addEventListener("abort", () => {
		stoppedAt ??= clock.now();
	});
	/** Whether `at` is too long after a stop to start something that may only wait for a libvirt that is gone. */
	const tooLate = (at: number): boolean =>
		stoppedAt !== null && at > stoppedAt + STOP_GRACE_MS;

	/**
	 * Runs `work` under the locks of the machine's disks. A disk another operation has is waited for, up to `waitMs`, as long as
	 * `work` has not said with `acts` that it now changes the machine: that is never tried twice.
	 */
	async function withMachine<T>(
		waitMs: number,
		work: (claim: VolumeClaim, acts: () => void) => Promise<T>,
	): Promise<T> {
		const until = clock.now() + waitMs;
		for (;;) {
			let acted = false;
			try {
				return await openMachine(vm, locks, name, (claim) =>
					work(claim, () => {
						acted = true;
					}),
				);
			} catch (error) {
				const busy =
					!acted && error instanceof NeoError && error.code === "UNAVAILABLE";
				if (
					!busy ||
					clock.now() >= until ||
					tooLate(clock.now() + BUSY_STEP_MS)
				)
					throw error;
				await clock.sleep(BUSY_STEP_MS);
			}
		}
	}

	const sameMachine = async () => {
		const machine = await vm.get(name);
		if (!machine || machine.id !== uuid)
			throw new MergeRefused(`${name} is a different machine now`);
		return machine;
	};

	/** The layers and the free room at the last look that read every size. */
	let known = { layers: 0, free: 0 };

	/**
	 * What every backup layer of the pool takes: each needs its room to be merged. `own` is what libvirt says this run's take, null
	 * when it cannot. A size that cannot be read is assumed the worst: every byte the disk lost since the last whole reading went
	 * into a layer (`whole` says whether it was read).
	 */
	async function layersTake(
		own: number | null,
		free: number,
	): Promise<{ bytes: number; whole: boolean }> {
		const listed = await vm.backupLayerVolumes().catch(() => null);
		const mine = new Set(state.disks?.map((d) => d.overlay));
		let others = 0;
		let ours = 0;
		let found = 0;
		let unread = listed === null;
		for (const { volume, allocationBytes } of listed ?? []) {
			if (allocationBytes === null) unread = true;
			else if (mine.has(volume)) {
				ours += allocationBytes;
				found += 1;
			} else others += allocationBytes;
		}
		const bytes = others + Math.max(own ?? 0, ours);
		// a list of a pool that was not refreshed may miss this run's layers: libvirt's word for the machine's disks stands in
		const whole = !unread && (own !== null || found === mine.size);
		if (whole) {
			known = { layers: bytes, free };
			return { bytes, whole };
		}
		const lost = Math.max(0, known.free - free);
		return { bytes: Math.max(bytes, known.layers + lost), whole };
	}

	/**
	 * The driver's verdict of the first try that looked at the disks: whether all of them were wholly on this run's layers. A later
	 * try finds what an earlier one merged itself, or a block job it left behind.
	 */
	let wholly: boolean | null = null;
	/** Whether the last try came after one that had looked: only then can its "part" be the work of this unit itself. */
	let lookedBefore = false;
	/** Another merge finished a disk before a try of this unit did: its file may have been written into while it was read. */
	let overtaken = false;

	/**
	 * The bases and layers this unit made, known from the snapshot on: a layer the pool does not list and that was never written
	 * down (merged back at once) is still locked with its base by every try to merge it.
	 */
	let made: string[] = [];
	/** A stop gives up the wait for the pool too: the merge is done by then, only the file of the layer stays. */
	const giveUp = () => tooLate(clock.now());

	/** Merges this run's layers, with the layers locked too: nothing removes or writes one meanwhile. */
	const merge = (waitMs: number) =>
		withMachine(waitMs, async (claim, acts) => {
			await sameMachine();
			const listed = await vm.backupLayerVolumes().catch(() => []);
			await claim([
				...made,
				...(state.disks?.flatMap((d) => [d.base, d.overlay]) ?? []),
				...listed
					.map((v) => v.volume)
					.filter((v) => v.endsWith(`${MARKER}${run}.qcow2`)),
			]);
			acts();
			lookedBefore = wholly !== null;
			return await vm.endBackupSnapshot(
				name,
				run,
				targets.length > 0 ? targets : undefined,
				{
					judged: (whole) => {
						wholly ??= whole;
					},
					// a unit that names no disks reads nothing, and finds the jobs a merge of neod's own left
					overtaken: () => {
						if (targets.length > 0) overtaken = true;
					},
					giveUp,
				},
			);
		});

	/** Whether no later try can do this merge: somebody has to change the machine first. */
	const hopeless = (error: unknown): boolean =>
		error instanceof MergeRefused ||
		error instanceof OwnerStep ||
		(error instanceof NeoError &&
			(error.code === "NOT_FOUND" || error.code === "INVALID"));

	/**
	 * The merge, again after a pause when it failed for a reason that may pass (libvirtd restarting, a machine that is busy), for
	 * as long as the unit has to stop (`STOP_SECONDS`). Each try is written down. `failed`: the words of the last try that failed.
	 */
	async function mergeAgain(
		why: string,
	): Promise<{ result: LayerResult; failed: string }> {
		let until: number | null = null;
		let failed = "";
		for (let attempt = 1; ; attempt++) {
			try {
				const busyMs = until === null ? MERGE_BUSY_MS : until - clock.now();
				return { result: await merge(busyMs), failed };
			} catch (error) {
				failed = wordsOf(error).message;
				say(`try ${attempt} to merge the machine's disks failed: ${failed}`);
				until ??= clock.now() + STOP_SECONDS * 1000;
				const next = clock.now() + MERGE_AGAIN_MS;
				if (hopeless(error) || next > until || tooLate(next)) throw error;
				save({
					message: sentences(why, `Try ${attempt} failed: ${failed}`),
				});
				await clock.sleep(MERGE_AGAIN_MS);
			}
		}
	}

	/** The cause first, then the merge, then what became of it. `said`: why it ends, when there are words for that. */
	async function end({ cause, message = "" }: End): Promise<void> {
		// a disk too full to take the cause does not hold the merge back: a cause that was never written is not read as "asked"
		save({ phase: "merging", cause, message });
		try {
			const done = await mergeAgain(message);
			// Never better than the first look: a disk that was not wholly on its layer then was written into while it was read.
			// And not worse: what a later try no longer finds, this unit merged itself. The first look's own "part" stands
			let { result } = done;
			if (wholly === true && lookedBefore) result = "merged";
			else if (wholly === false && result === "merged") result = "part";
			// whichever try saw it: when the other merge began cannot be told, and a doubtful copy is no backup.
			// Only a collision with neod's own commit is seen: a merge finished between two tries reads as "merged". What was read is
			// whole all the same, since the end is asked for after every disk is read.
			if (overtaken) result = "part";
			save({
				phase: "ended",
				result,
				message:
					result === "merged" || !done.failed
						? message
						: sentences(message, `A first try failed: ${done.failed}`),
			});
		} catch (error) {
			const words = wordsOf(error);
			save({
				phase: "ended",
				result: "failed",
				message: sentences(message, words.message),
				ownerStep: words.ownerStep,
			});
		}
	}

	/** "held" when the layer is in place and written down; how to end it at once when it is not; null when there is none. */
	async function begin(): Promise<"held" | End | null> {
		let asked = false;
		try {
			const written = await withMachine(BEGIN_BUSY_MS, async (claim, acts) => {
				await deps.point?.("locks");
				const machine = await sameMachine();
				await claim(
					targets.map((target) => {
						const volume = machine.disks.find(
							(d) => d.target === target,
						)?.volume;
						if (!volume)
							throw new NeoError("NOT_FOUND", `${name} has no disk ${target}`);
						return overlayName(volume, run, MARKER);
					}),
				);
				// a layer made while the pool cannot be refreshed would be a file it does not know
				await vm.volumes("neo-vms").catch((error: unknown) => {
					say(
						`the machine storage could not be refreshed: ${error instanceof Error ? error.message : "?"}`,
					);
					throw new PoolBusy();
				});
				const free = await deps.freeBytes();
				const layers = await layersTake(null, free);
				if (!layers.whole) throw new NeoError("CONFLICT", UNSIZED);
				if (free < Math.max(params.floorBytes, FLOOR_BYTES) + layers.bytes)
					throw new NeoError(
						"CONFLICT",
						`The disk that holds the VM pool is too full for a backup of ${name} while it runs (${gib(free)} GiB free)`,
					);
				// the driver's own look, before anything is made: what it refuses is said at once, and there is nothing to merge back
				const can = await vm.backupSnapshotSupport(name, targets);
				if (!can.ok) throw new NeoError("CONFLICT", can.reason);
				if (signal.aborted)
					throw new NeoError("CONFLICT", "The layer's unit was stopped");
				asked = true;
				acts();
				const snapshot = await vm.beginBackupSnapshot(name, run, targets);
				made = snapshot.disks.flatMap((d) => [d.base, d.overlay]);
				const listed = await vm.backupLayerVolumes().catch((error: unknown) => {
					say(
						`the layers could not be listed: ${error instanceof Error ? error.message : "?"}`,
					);
					return [];
				});
				// a copy started just now, so the pool does not know the file: nobody would hold its base. Merged here, under the locks
				if (
					snapshot.disks.some(
						(d) => !listed.some((v) => v.volume === d.overlay),
					)
				) {
					await vm.endBackupSnapshot(name, run, targets, { giveUp });
					asked = false;
					throw new PoolBusy();
				}
				await deps.point?.("snapshot");
				return save({
					phase: "held",
					disks: snapshot.disks.map(({ target, base, overlay }) => ({
						target,
						base,
						overlay,
					})),
					freeBytes: free,
				});
			});
			// box 1 never hears of a layer that is not written down, and the disk may be full: it goes back at once
			return written
				? "held"
				: { cause: "room", message: `${UNWRITTEN}, so the disks were merged` };
		} catch (error) {
			const words = wordsOf(error);
			say(`the layer could not be made: ${words.message}`);
			// a snapshot whose answer never came may be there all the same: it goes back at once
			if (asked)
				await mergeAgain("").catch((failed) =>
					say(`and what was made of it stays: ${wordsOf(failed).message}`),
				);
			save({
				phase: "ended",
				cause: signal.aborted ? "stopped" : null,
				result: "failed",
				message: words.message,
				ownerStep: words.ownerStep,
				// only a refusal from before anything was made: another copy in the pool, or a disk or libvirt that is busy
				...(!asked &&
				!signal.aborted &&
				(error instanceof PoolBusy ||
					(error instanceof NeoError && error.code === "UNAVAILABLE"))
					? { busy: true }
					: {}),
			});
			return null;
		}
	}

	/** Watches the held layer until something ends it. It looks, decides, and only then writes. */
	async function watch(): Promise<End> {
		const since = clock.now();
		let renewedAt = since;
		let word = readText(join(dir, RENEW_FILE));
		let nextLook = since;
		let told = false;
		for (;;) {
			if (signal.aborted) return { cause: "stopped" };
			if (existsSync(join(dir, END_FILE))) return { cause: "asked" };
			const now = clock.now();
			const said = readText(join(dir, RENEW_FILE));
			if (said !== word) {
				word = said;
				renewedAt = now;
			}
			if (now - renewedAt >= LEASE_MS) return { cause: "lease" };
			if (now - since >= MAX_HELD_MS)
				return {
					cause: "lease",
					message:
						"The layer was held for 48 hours, the longest neod allows; the disks are merged",
				};
			if (now >= nextLook) {
				let free: number;
				try {
					free = await deps.freeBytes();
				} catch {
					return { cause: "room", message: NO_FREE };
				}
				const own = await vm.backupOverlayBytes(name, run).catch(() => null);
				const layers = await layersTake(own, free);
				if (!layers.whole && !told) {
					told = true;
					say(
						"the size of a backup layer could not be read; the worst is assumed",
					);
				}
				const needed = FLOOR_BYTES + layers.bytes;
				if (free < needed)
					return { cause: "room", message: tooFull(free, layers.bytes) };
				save(
					{ overlayBytes: own ?? state.overlayBytes, freeBytes: free },
					false,
				);
				nextLook = now + nextLookMs(free, needed, LOOK_MS);
			}
			await clock.sleep(TICK_MS, signal);
		}
	}

	// the intent: a unit that is killed from here on has said what it was about to do
	const announced = save({});
	try {
		await deps.point?.("intent");
		// one unit works on a machine's layer at a time, for as long as it lives
		await locks.hold([`layer/${name}`], async () => {
			if (params.mode === "merge") return await end({ cause: "asked" });
			// nothing new is made on a disk that takes no more
			if (!announced) throw new NeoError("CONFLICT", UNWRITTEN);
			const made = await begin();
			if (made) await end(made === "held" ? await watch() : made);
		});
	} catch (error) {
		const words = wordsOf(error);
		say(`the layer's unit stopped: ${words.message}`);
		save({
			phase: "ended",
			result: state.result ?? "failed",
			message: words.message,
		});
	}
	return state;
}

export function createVmLayerJob(getDeps: () => VmLayerDeps) {
	return defineJob({
		// not in `JobKind`: no job of a panel, only a unit the agent of a second box starts (registered in `jobs/entry.ts`)
		kind: LAYER_KIND as unknown as JobKind,
		params: VmLayerParams,
		steps: (p) => [p.mode === "merge" ? "Merge the layer" : "Hold the layer"],
		target: (p) => p.name,
		async run(ctx) {
			if (!ctx.dir) throw new Error("This job has no folder");
			ctx.step(0, "running");
			const state = await keepLayer(
				ctx.params,
				ctx.dir,
				getDeps(),
				ctx.signal,
				ctx.log,
			);
			ctx.step(0, "done");
			return { result: state.result, cause: state.cause };
		},
	});
}

export const vmLayerJob = createVmLayerJob(() => ({
	vm: createRealVm({}),
	locks: unitLocks(),
	freeBytes: () => statfs(POOL_DIRS["neo-vms"]).then((s) => s.bavail * s.bsize),
}));
