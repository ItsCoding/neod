import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	itemTag,
	NEO_ITEM_ID,
	NeoError,
	type NeoSelfStagedMeta,
	type RestorePointView,
	type RestoreRequest,
	type RetentionPolicy,
} from "@neo/shared";
import type { Database } from "better-sqlite3";
import { backupDatabaseCopy } from "../../autoupdate/db-copy.js";
import type { JobService } from "../../jobs/service.js";
import { pointRun } from "../cleanup.js";
import { stampOf } from "../docker/service.js";
import type { NeoBackupHooks } from "../items/drivers/neo.js";
import type { ResticPort } from "../items/restic-port.js";
import type { RunLedger } from "../items/runs.js";
import { prepareStaging, sweepStaging } from "./backup.js";
import {
	type Conversations,
	type NeoSelfPaths,
	SELF_TREE,
	stagingBaseOf,
} from "./paths.js";
import { BEFORE_PREFIX, PRE_RESTORE_COPY } from "./swap.js";

// What the items layer asks of neo's own backup (`NeoBackupHooks`): start a backup, list the restore points, restore (as a copy, or
// in place), delete a point and verify. The work itself is the two jobs, `neo.backup` and `neo.restore`.

/**
 * A staging folder nobody owns any more (it holds a copy of the database and the vault key) is removed after this long. Asked for
 * only while no run of neod is going on; one that is being made ready is younger.
 */
export const STAGING_MAX_AGE_MS = 3_600_000;

export interface NeoSelfHooksDeps {
	db: { $client: Database };
	clock: () => number;
	zone: () => string;
	jobs: Pick<JobService, "start" | "get" | "list">;
	restic: ResticPort;
	ledger: RunLedger;
	paths: NeoSelfPaths;
	/** See `StagingDeps.conversations`. */
	conversations?: () => Promise<Conversations | null>;
	/** Forgets the archives of conversations whose backup is not there any more. */
	dropArchives: () => Promise<void>;
	/** The retention of neo's series: the item's own, or the defaults of the neo group. */
	retention: () => RetentionPolicy;
}

const NO_POINT = "That backup is not part of neod";

export function createNeoSelfHooks(d: NeoSelfHooksDeps): NeoBackupHooks {
	const busy = () => {
		if (
			d.ledger.list({ itemId: NEO_ITEM_ID, results: ["running"], limit: 1 })
				.length > 0
		)
			throw new NeoError(
				"CONFLICT",
				"busy: neod has a backup or restore running",
			);
	};

	const snapshots = async () =>
		(await d.restic.snapshotsWithTag(itemTag(NEO_ITEM_ID))).filter((s) =>
			s.paths.some((p) => p === SELF_TREE || p.startsWith(`${SELF_TREE}/`)),
		);

	/** A name that no staging folder and no restored folder uses yet: the stamp, then `-2`, `-3`... */
	const freeStamp = (taken: (stamp: string) => boolean): string => {
		const base = stampOf(d.clock(), d.zone());
		let stamp = base;
		for (let n = 2; taken(stamp); n += 1) stamp = `${base}-${n}`;
		return stamp;
	};

	return {
		async start(trigger) {
			const { repoDir, image } = await d.restic.repoReady();
			busy();
			await sweepStaging(
				d.paths.stagingRoot,
				d.clock(),
				STAGING_MAX_AGE_MS,
			).catch(() => []);
			const runId = randomUUID();
			const { staged, ...prepared } = await prepareStaging(runId, {
				paths: d.paths,
				db: d.db.$client,
				conversations: d.conversations,
			});
			try {
				const job = await d.jobs.start("neo.backup", {
					itemId: NEO_ITEM_ID,
					runId,
					repoDir,
					image,
					staged,
					...prepared,
					retention: d.retention(),
					zone: d.zone(),
					trigger,
				});
				d.ledger.start({
					id: runId,
					itemId: NEO_ITEM_ID,
					kind: "backup",
					trigger,
					jobId: job.id,
				});
				return { jobId: job.id };
			} catch (error) {
				await rm(staged, { recursive: true, force: true });
				throw error;
			}
		},

		async points(): Promise<RestorePointView[]> {
			if (!d.restic.configured()) return [];
			return (await snapshots()).map((s) => ({
				pointId: s.id,
				at: s.time,
				bytes: s.bytes,
				consistency: null,
				verifiedAt: null,
				snapshotId: s.id,
				folder: null,
				...pointRun(s.tags),
			}));
		},

		async restore(req: RestoreRequest) {
			if (req.what.kind === "paths")
				throw new NeoError(
					"UNAVAILABLE",
					"Restoring single files is not available yet",
				);
			if (req.what.kind !== "whole")
				throw new NeoError("INVALID", "neod is restored whole");
			if (req.where !== "copy" && req.where !== "in-place")
				throw new NeoError("INVALID", "Restore neod as a copy or in place");
			const inPlace = req.where === "in-place";
			// the safety rule of every restore over data: neo's name, checked here and not trusted from the sheet
			if (inPlace && req.confirm !== "neo")
				throw new NeoError(
					"INVALID",
					"Type neo to restore over the current database",
				);
			const snap = (await snapshots()).find(
				(s) =>
					s.id === req.pointId ||
					(req.pointId.length >= 8 && s.id.startsWith(req.pointId)),
			);
			if (!snap) throw new NeoError("NOT_FOUND", NO_POINT);
			const { repoDir, image } = await d.restic.repoReady();
			busy();
			const runId = randomUUID();
			const common = {
				itemId: NEO_ITEM_ID,
				runId,
				repoDir,
				image,
				snapshotId: snap.id,
			};

			if (!inPlace) {
				const dest = (stamp: string) =>
					join(d.paths.restoredRoot, `neo-${stamp}`);
				const stamp = freeStamp((s) => existsSync(dest(s)));
				const job = await d.jobs.start("neo.restore", {
					...common,
					target: "copy",
					destDir: dest(stamp),
				});
				d.ledger.start({
					id: runId,
					itemId: NEO_ITEM_ID,
					kind: "restore",
					trigger: "manual",
					jobId: job.id,
				});
				return { jobId: job.id };
			}

			// in place: neo stops while the swap runs, so nothing else may be running
			const others = d.jobs.list({ active: true });
			if (others.length > 0)
				throw new NeoError(
					"CONFLICT",
					`busy: ${others.length === 1 ? "another job is" : `${others.length} other jobs are`} running (${[...new Set(others.map((j) => j.kind))].join(", ")}); restore neod when they are done`,
				);
			const stagingBase = stagingBaseOf(d.paths.stagingRoot);
			const stagingId = freeStamp(
				(s) =>
					existsSync(join(stagingBase, s)) ||
					existsSync(join(d.paths.restoredRoot, `${BEFORE_PREFIX}${s}`)),
			);
			const keptAside = join(
				d.paths.restoredRoot,
				`${BEFORE_PREFIX}${stagingId}`,
			);
			// first the copy of the current database, so that nothing is lost whatever happens next
			await mkdir(keptAside, { recursive: true, mode: 0o700 });
			await chmod(keptAside, 0o700);
			let copy: string;
			try {
				copy = await backupDatabaseCopy(
					d.db.$client,
					keptAside,
					PRE_RESTORE_COPY.replace(/\.db$/, ""),
				);
			} catch (error) {
				await rm(keptAside, { recursive: true, force: true });
				throw error;
			}
			const meta: NeoSelfStagedMeta = {
				runId,
				startedAt: d.clock(),
				snapshotId: snap.id,
				preRestoreCopy: copy,
			};
			try {
				const job = await d.jobs.start("neo.restore", {
					...common,
					target: "in-place",
					stagingId,
					staged: join(stagingBase, stagingId),
					restoredRoot: d.paths.restoredRoot,
					meta,
				});
				d.ledger.start({
					id: runId,
					itemId: NEO_ITEM_ID,
					kind: "restore",
					trigger: "manual",
					jobId: job.id,
				});
				return { jobId: job.id };
			} catch (error) {
				// the copy stays: it is the owner's, named in no result, but harmless; a failed start leaves nothing else
				await rm(keptAside, { recursive: true, force: true });
				throw error;
			}
		},

		async deletePoint(pointId) {
			await d.restic.forgetOfItem(itemTag(NEO_ITEM_ID), [pointId]);
			await d.dropArchives();
		},

		// a backup of neo is checked with the repository
		async verify() {
			return d.restic.verify();
		},
	};
}
