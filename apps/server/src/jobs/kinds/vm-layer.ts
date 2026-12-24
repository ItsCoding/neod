import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import {
	createRealVm,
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
// A full disk ends in a merge too: nothing that is decided or merged waits for a file of this unit to be written, and a size that
// cannot be read is assumed the worst. Nothing here asks for the pool's strict listing (`volumes`): libvirt refuses that while a
// clone or a transfer runs in the pool, which is when the disk fills.
//
// In the mode "merge" it only merges a layer an earlier unit (or an earlier release) left behind.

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
const MARKER = ".neo-bk-";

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
				if (!busy || clock.now() >= until) throw error;
				await clock.sleep(BUSY_STEP_MS);
			}
		}
	}

	const sameMachine = async () => {
		const machine = await vm.get(name);
		if (!machine || machine.id !== uuid)
			throw new NeoError("CONFLICT", `${name} is a different machine now`);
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

	/** Merges this run's layers, with the layers locked too: nothing removes or writes one meanwhile. */
	const merge = () =>
		withMachine(MERGE_BUSY_MS, async (claim, acts) => {
			await sameMachine();
			const listed = await vm.backupLayerVolumes().catch(() => []);
			await claim([
				...(state.disks?.flatMap((d) => [d.base, d.overlay]) ?? []),
				...listed
					.map((v) => v.volume)
					.filter((v) => v.endsWith(`${MARKER}${run}.qcow2`)),
			]);
			acts();
			return await vm.endBackupSnapshot(
				name,
				run,
				targets.length > 0 ? targets : undefined,
			);
		});

	/**
	 * The merge, again after a pause when it failed (libvirtd restarting, a machine that is busy), for as long as the unit has to
	 * stop (`STOP_SECONDS`). Each try is written down.
	 */
	async function mergeAgain(why: string): Promise<LayerResult> {
		let until: number | null = null;
		for (let attempt = 1; ; attempt++) {
			try {
				return await merge();
			} catch (error) {
				const failed = wordsOf(error).message;
				say(`try ${attempt} to merge the machine's disks failed: ${failed}`);
				until ??= clock.now() + STOP_SECONDS * 1000;
				// a step for the owner is not done by waiting
				if (error instanceof OwnerStep || clock.now() + MERGE_AGAIN_MS > until)
					throw error;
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
			const result = await mergeAgain(message);
			save({ phase: "ended", result, message });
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
				const free = await deps.freeBytes();
				const layers = await layersTake(null, free);
				if (!layers.whole) throw new NeoError("CONFLICT", UNSIZED);
				if (free < Math.max(params.floorBytes, FLOOR_BYTES) + layers.bytes)
					throw new NeoError(
						"CONFLICT",
						`The disk that holds the VM pool is too full for a backup of ${name} while it runs (${gib(free)} GiB free)`,
					);
				if (signal.aborted)
					throw new NeoError("CONFLICT", "The layer's unit was stopped");
				asked = true;
				acts();
				const made = await vm.beginBackupSnapshot(name, run, targets);
				await deps.point?.("snapshot");
				return save({
					phase: "held",
					disks: made.disks.map(({ target, base, overlay }) => ({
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
			// a full disk must not keep a left-over from being merged
			const step = (to: "running" | "done") => {
				try {
					ctx.step(0, to);
				} catch {}
			};
			step("running");
			const state = await keepLayer(
				ctx.params,
				ctx.dir,
				getDeps(),
				ctx.signal,
				ctx.log,
			);
			step("done");
			return { result: state.result, cause: state.cause };
		},
	});
}

export const vmLayerJob = createVmLayerJob(() => ({
	vm: createRealVm({}),
	locks: unitLocks(),
	freeBytes: () => statfs(POOL_DIRS["neo-vms"]).then((s) => s.bavail * s.bsize),
}));
