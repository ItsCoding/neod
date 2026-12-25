import {
	BACKUP_KEEP_DAYS,
	type BackupRunTrigger,
	itemTag,
	type RetentionPolicy,
} from "@neo/shared";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { autoUpdateRun, backupRun, dockerBackupRun } from "../db/schema.js";
import {
	type ResticSetup,
	resticFailure,
	resticRun,
	resticSnapshots,
	type Snapshot,
} from "./docker/restic.js";
import { BackupNotes } from "./notes.js";
import { type CleanupEntry, planCleanup } from "./retention.js";
import { hostZone } from "./time.js";

// The database side of the clean-up: which run made which snapshot, what the owner chose, and then `planCleanup` picks the ids.
// Anything that cannot be read throws before something is forgotten.

/** The tag that says which run made a snapshot, also when the run failed or its row is not settled yet. */
export const runTag = (runId: string): string => `run:${runId}`;

/** The run a snapshot's tags name, if they do. */
export const runOfTags = (tags: readonly string[]): string | undefined =>
	tags.find((t) => t.startsWith("run:"))?.slice("run:".length);

/** `runId` of a restore point. */
export const pointRun = (tags: readonly string[]): { runId?: string } => {
	const runId = runOfTags(tags);
	return runId ? { runId } : {};
};

/** A run that ended badly: a choice for its backup does not count, the normal clean-up applies. */
const failedRun = (result: string | undefined): boolean =>
	result !== undefined && result !== "succeeded" && result !== "running";

/** Where the runs of an item are: stacks have a table of their own, the others share one. */
export type RunsOf = "stacks" | { itemId: string };

interface RunRow {
	runId: string;
	snapshotId: string | null;
	trigger: BackupRunTrigger | null;
	result: string;
}

function runRows(db: Db, of: RunsOf): RunRow[] {
	if (of === "stacks")
		return db
			.select()
			.from(dockerBackupRun)
			.where(eq(dockerBackupRun.kind, "backup"))
			.all()
			.map((r) => ({
				runId: r.id,
				snapshotId: r.snapshotId,
				trigger: r.trigger,
				result: r.result,
			}));
	return db
		.select()
		.from(backupRun)
		.where(eq(backupRun.itemId, of.itemId))
		.all()
		.filter((r) => r.kind === "backup")
		.map((r) => ({
			runId: r.id,
			snapshotId: r.snapshotId,
			trigger: r.trigger,
			result: r.result,
		}));
}

/** The row of a snapshot: by the run its tag names, else by the snapshot id a settled run stored. */
function rowFinder(rows: RunRow[]): (snap: Snapshot) => RunRow | undefined {
	const byRun = new Map(rows.map((r) => [runTag(r.runId), r]));
	const bySnapshot = new Map(
		rows.flatMap((r) => (r.snapshotId ? [[r.snapshotId, r] as const] : [])),
	);
	return (snap) =>
		snap.tags.map((t) => byRun.get(t)).find((r) => r !== undefined) ??
		bySnapshot.get(snap.id);
}

/** The run that is cleaning up: its row is not written or settled yet, so it says itself who started it. */
export interface CurrentRun {
	runId: string;
	snapshotId: string | null;
	trigger: BackupRunTrigger;
	good: boolean;
}

export interface SnapshotCleanup {
	setup: ResticSetup;
	db: Db;
	/** The tag every snapshot of the item carries. */
	tag: string;
	runs: RunsOf;
	current: CurrentRun;
	policy: RetentionPolicy;
	zone: string;
	now: number;
	before: { zone: string; keepOldest: boolean };
	/** The tag of the copies made before an update (stacks only). */
	preUpdateTag?: string;
	/** The newest snapshot of this kind stays, whatever the policy says. */
	keepNewest?: (snap: Snapshot) => boolean;
	signal?: AbortSignal;
}

/** Applies the clean-up to one item's snapshots: picks the ids in `planCleanup` and forgets exactly these. */
export async function cleanUpSnapshots(
	o: SnapshotCleanup,
): Promise<{ kept: number; removed: number }> {
	// a list that cannot be read throws: nothing is forgotten on it
	const listed = await resticSnapshots(
		o.setup,
		["--tag", o.tag],
		o.signal ? { signal: o.signal } : {},
	);
	// read after the listing, right before the forget: a choice made while restic answered counts
	const notes = new BackupNotes(o.db);
	const values = notes.all();
	const rowOf = rowFinder(runRows(o.db, o.runs));
	const runIds = new Map<string, string>();
	const entries = listed.map((snap): CleanupEntry => {
		const mine = snap.id === o.current.snapshotId;
		const row = mine ? undefined : rowOf(snap);
		const runId = mine ? o.current.runId : row?.runId;
		if (runId) runIds.set(snap.id, runId);
		const state = mine
			? o.current.good
				? "good"
				: "failed"
			: row?.result === "succeeded"
				? "good"
				: row?.result === "running"
					? "running"
					: "failed";
		const preUpdate =
			o.preUpdateTag !== undefined && snap.tags.includes(o.preUpdateTag);
		return {
			id: snap.id,
			at: snap.time,
			trigger: preUpdate
				? "pre-update"
				: mine
					? o.current.trigger
					: (row?.trigger ?? null),
			known: mine || row !== undefined,
			state,
			keep:
				(state !== "failed" && runId ? values.get(runId)?.keep : undefined) ??
				"auto",
		};
	});
	const stays = o.keepNewest
		? listed.filter(o.keepNewest).sort((a, b) => b.time - a.time)[0]?.id
		: undefined;
	const drop = planCleanup(entries, {
		policy: o.policy,
		zone: o.zone,
		now: o.now,
		since: notes.since(),
		before: o.before,
	}).filter((id) => id !== stays);
	if (drop.length > 0) {
		const gone = await resticRun(
			o.setup,
			["forget", ...drop],
			o.signal ? { signal: o.signal } : {},
		);
		if (gone.code !== 0) throw new Error(resticFailure(gone.lines, gone.code));
		notes.remove(drop.flatMap((id) => runIds.get(id) ?? []));
	}
	return { kept: listed.length - drop.length, removed: drop.length };
}

/**
 * The clean-up of an item whose runs are `backup_run` rows (folders, other servers, neod), called by its own backup job. Until
 * now restic picked by policy here: days counted in UTC, and the oldest stayed while a place was free.
 */
export function cleanUpItemSnapshots(o: {
	setup: ResticSetup;
	db: Db;
	itemId: string;
	runId: string;
	snapshotId: string | null;
	trigger: "manual" | "scheduled";
	good: boolean;
	retention: RetentionPolicy;
	/** The server's zone; absent in a job that was started before the parameter was there. */
	zone?: string | undefined;
	now: number;
	signal: AbortSignal;
	keepNewest?: (snap: Snapshot) => boolean;
}): Promise<{ kept: number; removed: number }> {
	return cleanUpSnapshots({
		setup: o.setup,
		db: o.db,
		tag: itemTag(o.itemId),
		runs: { itemId: o.itemId },
		current: {
			runId: o.runId,
			snapshotId: o.snapshotId,
			trigger: o.trigger,
			good: o.good,
		},
		policy: o.retention,
		zone: o.zone ?? hostZone(),
		now: o.now,
		before: { zone: "UTC", keepOldest: true },
		signal: o.signal,
		...(o.keepNewest ? { keepNewest: o.keepNewest } : {}),
	});
}

/** The snapshots of a stack the owner asked to keep (until deleted, or for days that are not over). */
export function keptByChoice(
	db: Db,
	snapshots: Snapshot[],
	now: number,
): Set<string> {
	const values = new BackupNotes(db).all();
	const rowOf = rowFinder(runRows(db, "stacks"));
	return new Set(
		snapshots
			.filter((snap) => {
				const row = rowOf(snap);
				const keep =
					row && !failedRun(row.result)
						? values.get(row.runId)?.keep
						: undefined;
				if (keep === "forever") return true;
				const days = keep ? BACKUP_KEEP_DAYS[keep] : undefined;
				return days !== undefined && now < snap.time + days * 86_400_000;
			})
			.map((snap) => snap.id),
	);
}

/** Snapshots that were forgotten by hand: the notes of the runs that made them go. */
export function removeNotesOfSnapshots(db: Db, ids: string[]): void {
	const runs = [
		...db
			.select({ id: dockerBackupRun.id })
			.from(dockerBackupRun)
			.where(inArray(dockerBackupRun.snapshotId, ids))
			.all(),
		...db
			.select({ id: backupRun.id })
			.from(backupRun)
			.where(inArray(backupRun.snapshotId, ids))
			.all(),
	];
	new BackupNotes(db).remove(runs.map((r) => r.id));
}

/** The rows of one machine's successful backups the clean-up removes. */
export function machineRowsToRemove(
	db: Db,
	rows: { id: string; startedAt: number; kind: "manual" | "scheduled" }[],
	rule: { policy: RetentionPolicy; zone: string; now: number },
): Set<string> {
	const notes = new BackupNotes(db);
	const values = notes.all();
	const since = notes.since();
	const safety = safetyBackups(db);
	return new Set(
		planCleanup(
			rows.map((row) => ({
				id: row.id,
				at: row.startedAt,
				trigger: row.kind,
				known: true,
				state: "good",
				keep: values.get(row.id)?.keep ?? "auto",
				todaysRule: row.startedAt < since && safety.has(row.id),
			})),
			{ ...rule, since, before: { zone: rule.zone, keepOldest: false } },
		),
	);
}

/** The machine backups that automatic updates made as their safety copy. */
function safetyBackups(db: Db): Set<string> {
	return new Set(
		db
			.select({ safety: autoUpdateRun.safety })
			.from(autoUpdateRun)
			.all()
			.flatMap((r) =>
				r.safety?.kind === "vm-backup" ? [r.safety.backupId] : [],
			),
	);
}
