import type {
	BackupItemGroup,
	BackupItemKind,
	BackupRunKind,
	BackupRunResult,
	BackupRunView,
	BackupTarget,
	GroupSchedule,
	ItemConfig,
	RestoreChainView,
	RestorePointView,
	RestoreRequest,
} from "@neo/shared";
import { NeoError } from "@neo/shared";
import type { z } from "zod";

// The registry of item kinds (B1). Every kind of thing that is backed up brings one driver: it lists its items, tells their runs
// and restore points in the common shapes, starts a backup, restores, deletes a point and verifies. The items service derives
// the state, the strip, the counts, the attention and the schedule from what the drivers say, once, for every kind.

/** One item as its kind knows it; the service adds the derived parts (state, strip, next run). */
export interface DriverItem {
	id: string;
	name: string;
	group: BackupItemGroup;
	/** Backups are switched on for this item. */
	enabled: boolean;
	/** The item's own schedule; null: the group's defaults show through. */
	own: GroupSchedule | null;
	/** When the schedule was last saved (a planned time before it waits for the next one); null: unknown. */
	savedAt: number | null;
	/** Size of this item's data in the repository, when known. */
	repoBytes?: number | null;
	links?: { app?: string };
	/** A machine's share and folder (plain-folder backups); null: none is chosen. */
	target?: BackupTarget | null;
	/** The parts that are switched on but not in the newest backup yet (a bind mount turned on since), by name: the item is incomplete. */
	missing?: string[];
	/** Those of `missing` that the next backup cannot take either (only the server kinds tell them apart). */
	missingGone?: string[];
	/** Nothing runs until the owner signs in to the account again. */
	signInNeeded?: boolean;
}

export interface RunQuery {
	itemId?: string | undefined;
	kinds?: BackupRunKind[] | undefined;
	results?: BackupRunResult[] | undefined;
	/** Only runs that started before / since this instant. */
	before?: number | undefined;
	since?: number | undefined;
	/** The newest `limit` runs. */
	limit: number;
}

export interface ItemKindDriver {
	kind: BackupItemKind;
	/** The schema of the item's configuration (`config.kind` equals `kind`). */
	config: z.ZodType<ItemConfig>;
	/** The items of this kind, now. Cheap and synchronous: a list is read on every sidebar refresh. */
	list(): DriverItem[];
	/** Runs of this kind's items, newest first. */
	runs(query: RunQuery): BackupRunView[];
	/**
	 * Real restore points of one item (snapshots after retention), newest first. `forSheet`: also say what only the server can
	 * know about restoring each one (a kind that has nothing to say ignores it).
	 */
	points(
		itemId: string,
		opts?: { forSheet?: boolean },
	): Promise<RestorePointView[]>;
	/** Starts a backup; rejects with CONFLICT ("busy: ...") while the item is busy with something else. */
	start(
		itemId: string,
		trigger: "scheduled" | "manual",
		/** `interactive: false`: nobody is at the item's own page, so the run never asks the owner for anything (a code). */
		opts?: { interactive?: boolean },
	): Promise<{ jobId: string }>;
	/** A scheduled backup that could not start for good (busy for two hours, share away): records the failure as a run. */
	startFailed?(itemId: string, error: unknown): void;
	restore(req: RestoreRequest): Promise<{ jobId: string; chain?: string }>;
	/** The progress of a restore that is a chain of jobs (a whole stack); null when this driver has no such chain. */
	restoreChain?(chain: string): RestoreChainView | null;
	deletePoint(itemId: string, pointId: string): Promise<void>;
	/** The clean-up is deleting this backup right now. */
	isBeingRemoved?(runId: string): boolean;
	/** Backups no clean-up reaches: they are not said to go at some time. */
	outOfReach?(itemId: string): Set<string>;
	verify(itemId: string, pointId?: string): Promise<{ jobId: string }>;
	getConfig(itemId: string): Promise<ItemConfig>;
	setConfig(itemId: string, config: ItemConfig): Promise<void>;
	/** Kinds with a table of their own (machines, stacks) switch their own flag; the others use the generic item row. */
	setEnabled?(itemId: string, enabled: boolean): Promise<void>;
	setSchedule?(itemId: string, schedule: GroupSchedule | null): Promise<void>;
	/** A machine only (B4): the disks of one backup with their sizes, for the per-disk summary of "what changed". */
	diskSizes?(
		itemId: string,
		pointId: string,
	): Promise<{ name: string; bytes: number; virtualSize: number }[]>;
	/**
	 * The restic tag every snapshot of the item carries (its space used is that of the snapshots with this tag). Absent: the item's
	 * own tag (`itemTag`), which the kinds that make their snapshots through the items layer use.
	 */
	spaceTag?(itemId: string): string | null;
	/** Resolves when the item's retention after a backup is over (a machine's runs on its own, after the backup), so that its space is measured after it. */
	spaceReady?(): Promise<void>;
	/** Saves `keptBytes` on a run of a kind that keeps its runs in a table of its own (machines, stacks); absent: the generic ledger does. */
	setRunKept?(runId: string, bytes: number): void;
	/** False: a backup cannot run yet (the kind is not finished or its target is missing); the scheduler skips the item. */
	canRun?(itemId: string): boolean;
	/** The kind's runs do not hold up the scheduled backups of other kinds. */
	detached?: boolean;
}

export class KindRegistry {
	private readonly drivers = new Map<BackupItemKind, ItemKindDriver>();

	/** Registers a driver; returns the function that removes it again. */
	register(driver: ItemKindDriver): () => void {
		if (this.drivers.has(driver.kind))
			throw new Error(`backup item kind registered twice: ${driver.kind}`);
		this.drivers.set(driver.kind, driver);
		return () => {
			if (this.drivers.get(driver.kind) === driver)
				this.drivers.delete(driver.kind);
		};
	}

	get(kind: BackupItemKind): ItemKindDriver | undefined {
		return this.drivers.get(kind);
	}

	require(kind: BackupItemKind): ItemKindDriver {
		const driver = this.drivers.get(kind);
		if (!driver)
			throw new NeoError("UNAVAILABLE", `Backups of ${kind} are not available`);
		return driver;
	}

	all(): ItemKindDriver[] {
		return [...this.drivers.values()];
	}
}

/** Registers a kind on a service's registry (`ItemsService.registerKind` is this with the service's own); returns the undo. */
export const registerKind = (
	registry: KindRegistry,
	driver: ItemKindDriver,
): (() => void) => registry.register(driver);
