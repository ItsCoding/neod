import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import {
	createRealVm,
	overlayIdOf,
	overlayName,
	POOL_DIRS,
	type VolumeClaim,
} from "@neo/host";
import { type JobKind, type LayerCause, NeoError } from "@neo/shared";
import {
	cutMessage,
	END_FILE,
	LAYER_KIND,
	type LayerState,
	RENEW_FILE,
	readText,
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
const MARKER = ".neo-bk-";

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
	/** Tests only: points of the start where a unit is held or cut. */
	point?(at: "intent" | "locks" | "snapshot"): Promise<void>;
}

/** Says how the layer ended when it was not the plain way; merged with what the merge says. */
type End = { cause: LayerCause; message?: string };

const gib = (bytes: number): string => (bytes / GIB).toFixed(1);
const tooFull = (free: number, layers: number): string =>
	`The disk that holds the VM pool got too full while the machine was being backed up (${gib(free)} GiB free, ${gib(layers)} GiB written meanwhile)`;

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
	const save = (change: Partial<LayerState>, durable = true): void => {
		state = { ...state, ...change };
		writeLayerState(dir, state, durable);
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

	const poolVolumes = async () => await vm.volumes("neo-vms");

	/** What every backup layer of the pool takes: each needs its room to be merged. */
	const layerBytes = async (): Promise<number> =>
		(await poolVolumes())
			.filter((v) => overlayIdOf(v.name)?.marker === MARKER)
			.reduce((sum, v) => sum + v.allocationBytes, 0);

	/** Merges this run's layers, with the layers locked too: nothing removes or writes one meanwhile. */
	const merge = () =>
		withMachine(MERGE_BUSY_MS, async (claim, acts) => {
			await sameMachine();
			await claim([
				...(state.disks?.map((d) => d.base) ?? []),
				...(await poolVolumes())
					.map((v) => v.name)
					.filter((v) => v.endsWith(`${MARKER}${run}.qcow2`)),
			]);
			acts();
			return await vm.endBackupSnapshot(
				name,
				run,
				targets.length > 0 ? targets : undefined,
			);
		});

	/** The cause first, then the merge, then what became of it. `said`: why it ends, when there are words for that. */
	async function end({ cause, message }: End): Promise<void> {
		save({ phase: "merging", cause, message: message ?? "" });
		try {
			const result = await merge();
			save({ phase: "ended", result });
		} catch (error) {
			const words = wordsOf(error);
			log(`the machine's disks could not be merged: ${words.message}`);
			save({
				phase: "ended",
				result: "failed",
				message: cutMessage(
					[message, words.message].filter(Boolean).join(". "),
				),
				ownerStep: words.ownerStep,
			});
		}
	}

	/** True when the layer is in place and written down; else the state says why not. */
	async function begin(): Promise<boolean> {
		let asked = false;
		try {
			await withMachine(BEGIN_BUSY_MS, async (claim, acts) => {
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
				const layers = await layerBytes();
				const free = await deps.freeBytes();
				if (free < Math.max(params.floorBytes, FLOOR_BYTES) + layers)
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
				save({
					phase: "held",
					disks: made.disks.map(({ target, base, overlay }) => ({
						target,
						base,
						overlay,
					})),
					freeBytes: free,
				});
			});
			return true;
		} catch (error) {
			const words = wordsOf(error);
			log(`the layer could not be made: ${words.message}`);
			// a snapshot whose answer never came may be there all the same: it goes back at once
			if (asked)
				await merge().catch((failed) =>
					log(`and what was made of it stays: ${wordsOf(failed).message}`),
				);
			save({
				phase: "ended",
				cause: signal.aborted ? "stopped" : null,
				result: "failed",
				message: words.message,
				ownerStep: words.ownerStep,
			});
			return false;
		}
	}

	/** Watches the held layer until something ends it. */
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
				nextLook = now + LOOK_MS;
				try {
					const [free, layers, own] = [
						await deps.freeBytes(),
						await layerBytes(),
						await vm.backupOverlayBytes(name, run),
					];
					save({ overlayBytes: own, freeBytes: free }, false);
					const needed = FLOOR_BYTES + layers;
					if (free < needed)
						return { cause: "room", message: tooFull(free, layers) };
					nextLook = now + nextLookMs(free, needed, LOOK_MS);
				} catch (error) {
					// unknown is not "too full": nothing is stopped on a look that failed
					if (!told) {
						told = true;
						log(
							`the room in the VM pool could not be looked at: ${wordsOf(error).message}`,
						);
					}
				}
			}
			await clock.sleep(TICK_MS, signal);
		}
	}

	// the intent: a unit that is killed from here on has said what it was about to do
	save({});
	try {
		await deps.point?.("intent");
		// one unit works on a machine's layer at a time, for as long as it lives
		await locks.hold([`layer/${name}`], async () => {
			if (params.mode === "merge") await end({ cause: "asked" });
			else if (await begin()) await end(await watch());
		});
	} catch (error) {
		const words = wordsOf(error);
		log(`the layer's unit stopped: ${words.message}`);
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
