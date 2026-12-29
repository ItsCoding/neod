import { statfs } from "node:fs/promises";
import { OwnerStep, type VmDriver } from "@neo/host";
import { type LayerEndWire, NeoError, type VmPoolName } from "@neo/shared";
import { watchOverlay } from "../../backups/overlay-watch.js";
import type { JobContext } from "../service.js";
import { GIB } from "./machine-create.js";
import { AWAY_WAIT, type AwayWait, whileAway } from "./on-box.js";
import type { VmBackupJobDeps, VmBackupParams } from "./vm-backup.js";
import { poolDir } from "./vm-backup-meta.js";

// The layer in front of a running machine's disks while the stream route reads them, as the job sees it: put it there, look
// after it, merge it. On this server the job does all of that itself with the driver (`localLayer`). On another box a unit of
// that box keeps the layer (`boxLayer`, `jobs/kinds/vm-layer.ts`): it merges also when this job or the connection is gone, so
// the job keeps what it read only when the unit says that it merged every disk and that it did so because it was asked.

/** How often the room in the VM pool is looked at, and how often a box's lease is renewed. */
const WATCH_MS = 15_000;
/** Free room that stays on top of what merging the layers needs. */
const FLOOR_BYTES = GIB;
/** A box's unit merges by itself this long after the last renewal (`LEASE_MS` of the unit): reading on is of no use then. */
const LOST_MS = 5 * 60_000;
/** How long a backup waits for another copy on the box to be done before its layer can be made. */
export const BUSY_WAIT = { maxMs: 10 * 60_000, pollMs: 10_000 };

export interface BackupLayer {
	/** Puts a layer in front of every target; answers the file that holds still, by target. */
	begin(targets: string[]): Promise<{ target: string; base: string }[]>;
	/** Looks after the held layer until `stop`: `abort` is aborted, with why, when the reading has to end. */
	watch(abort: AbortController): { stop(): void };
	/**
	 * Merges, whatever happened before. Returns only when what was read can be kept; throws the words for the owner
	 * otherwise. `failure`: why the backup failed before this (undefined when every disk was read).
	 */
	end(targets: string[], failure: unknown): Promise<void>;
}

const reason = (error: unknown): string =>
	error instanceof Error ? error.message : "unknown error";

// a job's message is cut at 500 characters: where the words of an error follow, this stands before them
const NOT_KEPT =
	"This backup was not kept. The next one starts from the beginning";

/** The watchdog's refusal; how it ends is added once the merge is over. */
export class PoolFull extends NeoError {
	constructor(free: number, overlay: number) {
		super(
			"CONFLICT",
			`The machine wrote ${(overlay / GIB).toFixed(1)} GiB while it was being backed up and the disk that holds the VM pool got too full (${(free / GIB).toFixed(1)} GiB free)`,
		);
	}
}

export function localLayer(
	ctx: JobContext<VmBackupParams>,
	deps: VmBackupJobDeps,
	vm: VmDriver,
	/** The pools of the disks that are read. */
	pools: () => VmPoolName[] = () => ["neo-vms"],
): BackupLayer {
	const p = ctx.params;
	return {
		async begin(targets) {
			const made = await vm.beginBackupSnapshot(p.machine, ctx.id, targets);
			return made.disks;
		},
		watch: (abort) =>
			watchOverlay({
				freeBytes:
					deps.watch?.freeBytes ??
					(() =>
						// each layer lies next to its disk: the fullest of those file systems counts
						Promise.all(
							pools().map((pool) =>
								statfs((deps.poolDirOf ?? poolDir)(pool)).then(
									(s) => s.bavail * s.bsize,
								),
							),
						).then((free) => Math.min(...free))),
				overlayBytes: () => vm.backupOverlayBytes(p.machine, ctx.id),
				floorBytes: FLOOR_BYTES,
				everyMs: deps.watch?.everyMs ?? WATCH_MS,
				onLow: ({ free, overlay }) => abort.abort(new PoolFull(free, overlay)),
				log: (line) => ctx.log(line),
			}),
		async end(targets, failure) {
			// Whatever happened, also a snapshot whose answer never came: the machine goes back onto its disks. Not stopped by
			// a cancel: the job's stop time is long enough for it.
			let mergeFailure: unknown;
			let ended: "merged" | "part" | "nothing" | null = null;
			try {
				ended = await vm.endBackupSnapshot(p.machine, ctx.id, targets);
			} catch (error) {
				mergeFailure = error;
				ctx.log(`the machine's disks could not be merged: ${reason(error)}`);
			}
			if (failure instanceof PoolFull)
				throw new NeoError(
					"CONFLICT",
					`${failure.message}; neod stopped the backup and ${mergeFailure ? "could not merge the machine's disks yet (it tries again within the hour)" : "merged the machine's disks again"}. ${NOT_KEPT}. Free up space, or back it up while it is shut down`,
				);
			if (failure) throw failure;
			// a layer was there when the disks were read and is gone now: somebody else wrote it into the file that was read
			if (ended === "nothing" || ended === "part")
				throw new NeoError(
					"CONFLICT",
					`The disks of ${p.machine} were merged by something else while they were read, so the copy cannot be trusted; run the backup again`,
				);
			if (mergeFailure)
				throw new NeoError(
					"UNAVAILABLE",
					// commands for the owner would be cut in a job's message: Home has room for them, and shows the refusal
					mergeFailure instanceof OwnerStep
						? `The backup was read, but the machine's disks could not be merged. Home says why and what to do. ${NOT_KEPT}`
						: `${NOT_KEPT}. The backup was read, but merging the machine's disks failed: ${reason(mergeFailure)}. neod tries again within the hour`,
				);
		},
	};
}

/** The box's unit does not hold the layer any more: what would be read now is not the disk at one moment. */
export class LayerGone extends NeoError {
	constructor(box: string) {
		super(
			"UNAVAILABLE",
			`${box} does not hold the machine's layer any more, so this backup was not kept. The next one starts from the beginning`,
		);
	}
}

/** What a box wrote goes into words the owner reads: printable characters only. */
const plain = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?");

/** Why a finished layer of a box does not give a backup, or null when it does (merged, and because this job asked). */
function refusalOf(
	end: LayerEndWire,
	machine: string,
	box: string,
): NeoError | null {
	const message = plain(end.message);
	if (end.result === "failed") {
		if (end.ownerStep)
			return new NeoError(
				"UNAVAILABLE",
				`${box} could not merge the machine's disks yet. Home says why and what to do. ${NOT_KEPT}`,
			);
		return new NeoError(
			"UNAVAILABLE",
			// a unit that is gone: its words already say that neod merges later (`UNIT_GONE` of the layer operations)
			message.endsWith("neod merges them later")
				? `${NOT_KEPT}. On ${box}: ${message}`
				: `${NOT_KEPT}. Merging the machine's disks on ${box} failed: ${message}. neod tries again within the hour`,
		);
	}
	if (end.cause === "lease")
		return new NeoError(
			"UNAVAILABLE",
			// the words of the unit say when it was the 48 hours; else its lease ran out
			message
				? `${NOT_KEPT}. On ${box}: ${message}`
				: `The connection to ${box} was gone for more than 5 minutes, so ${box} put its disk back together by itself. ${NOT_KEPT}`,
		);
	if (end.cause === "room")
		return new NeoError(
			"CONFLICT",
			`${NOT_KEPT}. On ${box}: ${message}; neod stopped the backup and ${box} merged the machine's disks again. Free up space on ${box}, or back it up while it is shut down`,
		);
	if (end.cause === "stopped")
		return new NeoError(
			"UNAVAILABLE",
			`${box} stopped the unit that held the machine's layer (was it restarted or updated?), and merged the disks by itself. ${NOT_KEPT}`,
		);
	if (end.result !== "merged")
		return new NeoError(
			"CONFLICT",
			`The disks of ${machine} on ${box} were merged by something else while they were read, so the copy cannot be trusted; run the backup again${message ? ` (${message})` : ""}`,
		);
	return null;
}

export function boxLayer(
	ctx: JobContext<VmBackupParams>,
	deps: VmBackupJobDeps,
	/** The box's driver: its `layers` is what the job talks to. */
	vm: VmDriver,
	/** Stops the reading and the waiting: a cancel. */
	signal: AbortSignal,
): BackupLayer {
	const p = ctx.params;
	const keeper = vm.layers;
	if (!keeper)
		throw new NeoError("INTERNAL", "This computer keeps no backup layers");
	const box = p.boxName ?? "the other computer";
	const away: AwayWait = deps.awayWait ?? AWAY_WAIT;
	const busy = deps.busyWait ?? BUSY_WAIT;
	/** Whether the box may have a unit of this run: true from the first question on, until it says that it made nothing. */
	let asked = false;
	let held = false;

	const sleep = (ms: number) =>
		new Promise<void>((done, fail) => {
			const onAbort = () => {
				clearTimeout(timer);
				fail(signal.reason);
			};
			const timer = setTimeout(() => {
				signal.removeEventListener("abort", onAbort);
				done();
			}, ms);
			signal.addEventListener("abort", onAbort, { once: true });
		});

	return {
		async begin(targets) {
			const input = {
				id: ctx.id,
				name: p.machine,
				uuid: p.uuid,
				targets,
				// room for what it writes meanwhile and for merging that back, and what stays free on top
				floorBytes: 2 * (p.budgetBytes ?? 0) + FLOOR_BYTES,
			};
			const until = Date.now() + busy.maxMs;
			for (;;) {
				signal.throwIfAborted();
				asked = true;
				// an answer that never came: asked again with the same id, the box's unit goes on meanwhile
				const made = await whileAway(
					() => keeper.begin(input, { signal }),
					away,
				).catch((error: unknown) => {
					// the box's own refusal says nothing about which computer it is
					if (signal.aborted || !(error instanceof NeoError)) throw error;
					if (error.code === "UNAVAILABLE") throw error;
					throw new NeoError(error.code, `On ${box}: ${plain(error.message)}`);
				});
				if (made.ok) {
					held = true;
					return made.disks;
				}
				asked = false;
				if (!made.busy || Date.now() >= until)
					throw new NeoError("CONFLICT", `On ${box}: ${plain(made.reason)}`);
				ctx.progress(0, `Waiting for ${box}: ${plain(made.reason)}`);
				ctx.log(`the layer is asked for again: ${plain(made.reason)}`);
				await sleep(busy.pollMs);
			}
		},
		watch(abort) {
			let stopped = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let renewed = Date.now();
			let told = false;
			const stop = () => {
				stopped = true;
				clearTimeout(timer);
			};
			const gone = () => {
				stop();
				abort.abort(new LayerGone(box));
			};
			const look = async () => {
				try {
					const layer = await keeper.keep(ctx.id);
					if (stopped) return;
					if (layer.phase !== "held") return gone();
					renewed = Date.now();
				} catch (error) {
					if (stopped) return;
					if (error instanceof NeoError && error.code === "NOT_FOUND")
						return gone();
					if (!told) ctx.log(`the lease on ${box}: ${reason(error)}`);
					told = true;
					if (Date.now() - renewed >= (deps.lostMs ?? LOST_MS)) return gone();
				}
				if (!stopped)
					timer = setTimeout(
						() => void look(),
						deps.watch?.everyMs ?? WATCH_MS,
					);
			};
			void look();
			return { stop };
		},
		async end(_targets, failure) {
			let end: LayerEndWire | null = null;
			let unreached: unknown;
			if (asked)
				try {
					// not stopped by a cancel: the merge goes on either way, and its answer is what counts
					end = await whileAway(() => keeper.end(ctx.id), away);
				} catch (error) {
					// NOT_FOUND: the box never got the first question, so there is nothing to merge
					if (!(error instanceof NeoError && error.code === "NOT_FOUND")) {
						unreached = error;
						ctx.log(`${box} could not be asked to merge: ${reason(error)}`);
					}
				}
			// there never was a layer that this job knew of: why it failed is the answer
			if (!held) throw failure;
			if (unreached || !end)
				throw new NeoError(
					"UNAVAILABLE",
					`neod could not reach ${box} to merge the machine's disks; ${box} puts them back together by itself after 5 minutes without word from neod. If ${box} was restarted or lost power, neod does it when ${box} is connected again. ${NOT_KEPT}`,
				);
			const refused = refusalOf(end, p.machine, box);
			if (refused) throw refused;
			if (failure) throw failure;
		},
	};
}
