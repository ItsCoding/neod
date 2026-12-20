import { eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { backupItemSpace } from "../../db/schema.js";
import { resticFailure, resticRun } from "../docker/restic.js";
import type { ResticPort } from "./restic-port.js";

// Space used per backup item (backups UX round, B1). The space an item uses is what `restic stats --mode raw-data` says for the
// snapshots that carry the item's tag: the data of the item's kept backups, deduplicated inside the item. Chunks that another item
// shares count for each of the items (the views say so). It is measured after every successful backup run of the item (its
// retention has run by then) and after a backup is deleted, at start for the items that have no value yet, one item at a time
// so that two restic containers never read the repository's index for this together.

/** A measuring that takes longer than this is given up (a big repository reads all of its trees). */
const MEASURE_MS = 60 * 60 * 1000;

/** What a kind tells about one item for measuring. */
export interface SpaceTarget {
	/** The tag of the item's snapshots. */
	tag: string;
	/** Resolves when the item's retention is over. */
	ready?: (() => Promise<void>) | undefined;
	/** Saves the value on a run (kinds with a table of their own). */
	setKept: (runId: string, bytes: number) => void;
}

export interface SpaceDeps {
	db: Db;
	clock: () => number;
	restic: Pick<ResticPort, "resticSetup"> | undefined;
	/** The tag and the way to save a value on a run of the item; null: the item is gone or its kind cannot be measured. */
	resolve: (itemId: string) => SpaceTarget | null;
	/** True while a backup of the item runs. */
	running: (itemId: string) => boolean;
	/** Appends one line to a job's log (the run that asked); failures of measuring go there, not into the run's result. */
	log?: ((jobId: string, line: string) => void) | undefined;
	onError?: ((what: string, error: unknown) => void) | undefined;
}

/** The numbers of `restic stats --json`: `total_size` and, when restic says it, the count of snapshots measured. */
export function parseStats(
	lines: string[],
): { bytes: number; snapshots: number | null } | null {
	for (const line of [...lines].reverse()) {
		const text = line.trim();
		if (!text.startsWith("{")) continue;
		try {
			const j = JSON.parse(text) as Record<string, unknown>;
			if (
				typeof j.total_size !== "number" ||
				!Number.isFinite(j.total_size) ||
				j.total_size < 0
			)
				continue;
			const count = j.snapshots_count;
			return {
				bytes: Math.round(j.total_size),
				snapshots:
					typeof count === "number" && Number.isInteger(count) && count >= 0
						? count
						: null,
			};
		} catch {}
	}
	return null;
}

interface Waiting {
	runs: { id: string; jobId: string | null }[];
	/** Asked only to fill a missing value: skipped when a backup of the item runs when its turn comes. */
	fill: boolean;
}

export class ItemSpace {
	private readonly waiting = new Map<string, Waiting>();
	private pumping: Promise<void> | undefined;

	constructor(private readonly d: SpaceDeps) {}

	/** The measured value of every item that has one. */
	all(): Map<string, { bytes: number; at: number }> {
		return new Map(
			this.d.db
				.select()
				.from(backupItemSpace)
				.all()
				.map((r) => [r.itemId, { bytes: r.bytes, at: r.at }]),
		);
	}

	has(itemId: string): boolean {
		return (
			this.d.db
				.select()
				.from(backupItemSpace)
				.where(eq(backupItemSpace.itemId, itemId))
				.get() !== undefined
		);
	}

	remove(itemId: string): void {
		this.d.db
			.delete(backupItemSpace)
			.where(eq(backupItemSpace.itemId, itemId))
			.run();
	}

	/**
	 * Measures the item soon (after the ones that wait). `run`: the backup run whose `keptBytes` the value becomes; `fill`: only
	 * to give an item that has no value one.
	 */
	request(
		itemId: string,
		opts: { run?: { id: string; jobId: string | null }; fill?: boolean } = {},
	): void {
		if (!this.d.restic) return;
		const wait = this.waiting.get(itemId) ?? { runs: [], fill: true };
		if (opts.run) wait.runs.push(opts.run);
		if (!opts.fill) wait.fill = false;
		this.waiting.set(itemId, wait);
		this.pumping ??= this.pump().finally(() => {
			this.pumping = undefined;
		});
	}

	/** Resolves when nothing waits and nothing is measured (tests, shutdown). */
	async idle(): Promise<void> {
		while (this.pumping) await this.pumping;
	}

	private async pump(): Promise<void> {
		for (;;) {
			const next = this.waiting.entries().next();
			if (next.done) return;
			const [itemId, wait] = next.value;
			this.waiting.delete(itemId);
			try {
				await this.one(itemId, wait);
			} catch (error) {
				this.d.onError?.("the space used of a backup item failed", error);
			}
		}
	}

	private async one(itemId: string, wait: Waiting): Promise<void> {
		const target = this.d.resolve(itemId);
		if (!target) return;
		if (wait.fill && wait.runs.length === 0 && this.d.running(itemId)) return;
		const say = (line: string) => {
			for (const run of wait.runs)
				if (run.jobId)
					try {
						this.d.log?.(run.jobId, line);
					} catch {}
		};
		let bytes: number | null;
		try {
			await target.ready?.();
			bytes = await this.measure(target.tag);
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			say(`The space used by this item could not be measured: ${why}`);
			this.d.onError?.(
				`the space used of ${itemId} could not be measured`,
				error,
			);
			return;
		}
		// no backup of the item is in the repository (nothing to measure): there is no value, and a run keeps none
		if (bytes === null) {
			this.remove(itemId);
			return;
		}
		const at = this.d.clock();
		this.d.db
			.insert(backupItemSpace)
			.values({ itemId, bytes, at })
			.onConflictDoUpdate({
				target: backupItemSpace.itemId,
				set: { bytes, at },
			})
			.run();
		// only the newest run gets the value: an older run's own size is not known any more (never wrong, rather unknown)
		for (const run of wait.runs.slice(-1))
			try {
				target.setKept(run.id, bytes);
			} catch (error) {
				this.d.onError?.("the space used could not be saved on a run", error);
			}
	}

	/** Bytes of the snapshots with `tag`, or null when none carries it. Throws with restic's words when restic fails. */
	private async measure(tag: string): Promise<number | null> {
		const restic = this.d.restic;
		if (!restic) return null;
		const setup = await restic.resticSetup();
		const out = await resticRun(
			setup,
			["stats", "--mode", "raw-data", "--tag", tag],
			{
				readOnlyRepo: true,
				json: true,
				signal: AbortSignal.timeout(MEASURE_MS),
			},
		);
		if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
		const stats = parseStats(out.lines);
		if (!stats) throw new Error("restic gave no size");
		if (stats.snapshots === 0) return null;
		return stats.bytes;
	}
}
