import { randomUUID } from "node:crypto";
import {
	ICLOUD_ITEM_ID,
	type ICloudAccountConfig,
	type ItemConfig,
	NeoError,
	ICloudSettings as Settings,
	storedICloudSettings,
} from "@neo/shared";
import { z } from "zod";
import type { JobService } from "../../jobs/service.js";
import type { DriverItem, ItemKindDriver } from "../items/kinds.js";
import type { RunLedger } from "../items/runs.js";
import { ownScheduleOf } from "../items/store.js";
import type { ICloudAccount } from "./account.js";
import { ICloudError, overlaps } from "./paths.js";
import { planRun, type RunFolderDeps } from "./run-folders.js";

// iCloud as a backup item (kind `icloud`, one row with a fixed id). Its runs are `backup_run`; a run is the job
// `icloud.sync`. The archive is files in a folder, not restic snapshots: restoring is opening it in Files.

const Config = Settings.extend({ kind: z.literal("icloud") });

export interface ICloudDriverDeps {
	account: ICloudAccount;
	ledger: RunLedger;
	jobs: Pick<JobService, "start" | "activeParams">;
	/** Where the folders of a run are, and who the worker is (see `planRun`). */
	folders: RunFolderDeps;
	clock: () => number;
}

const skippedLine = (count: number): string[] =>
	count > 0
		? [`${count} ${count === 1 ? "item" : "items"} (named on the iCloud page)`]
		: [];

/** The folders a run writes: the legacy `path`, or the folder of each part. */
const paramsPath = z.object({
	path: z.string().optional(),
	drive: z.object({ path: z.string() }).nullish(),
	photos: z.object({ path: z.string() }).nullish(),
});
const writtenBy = (params: unknown): string[] => {
	const p = paramsPath.safeParse(params);
	if (!p.success) return [];
	return [p.data.path, p.data.drive?.path, p.data.photos?.path].filter(
		(path): path is string => typeof path === "string",
	);
};
const paramsPaths = z.object({ paths: z.array(z.string()) });

/** An iCloud run that writes into one of `paths` now: a folder backup or restore of them has to wait. */
export function icloudWriting(
	jobs: Pick<JobService, "activeParams">,
	paths: readonly string[],
): boolean {
	return jobs
		.activeParams("icloud.sync")
		.some((row) =>
			writtenBy(row.params).some((own) =>
				paths.some((path) => overlaps(path, own)),
			),
		);
}

/** One iCloud job at a time, and never while the folder it writes is being read by a backup or written by a restore. */
export function assertICloudFree(
	jobs: Pick<JobService, "activeParams">,
	folders: string | readonly string[],
): void {
	const written = typeof folders === "string" ? [folders] : folders;
	if (
		jobs.activeParams("icloud.sync").length > 0 ||
		jobs.activeParams("icloud.test").length > 0
	)
		throw new NeoError("CONFLICT", "busy: iCloud is being copied or tested");
	// the folders are being moved: a scheduled run waits ("busy:"), it does not start in the middle of a move
	if (jobs.activeParams("icloud.move").length > 0)
		throw new NeoError("CONFLICT", "busy: the iCloud folders are being moved");
	// a Google Photos repair writes into this archive (sidecars, `.neo/overrides.json`): two writers of one folder never run together
	if (
		jobs.activeParams("takeout.apply").length > 0 ||
		jobs.activeParams("takeout.undo").length > 0
	)
		throw new NeoError(
			"CONFLICT",
			"busy: a Google Photos repair is writing into the iCloud archive",
		);
	for (const kind of ["folder.backup", "folder.restore"] as const)
		for (const row of jobs.activeParams(kind)) {
			const p = paramsPaths.safeParse(row.params);
			if (
				p.success &&
				p.data.paths.some((other) =>
					written.some((own) => overlaps(other, own)),
				)
			)
				throw new NeoError(
					"CONFLICT",
					"busy: a folder backup or restore is using the archive folder",
				);
		}
}

export function createICloudDriver(d: ICloudDriverDeps): ItemKindDriver {
	const need = (): ICloudAccountConfig => {
		const settings = d.account.settings();
		if (!settings) throw new NeoError("NOT_FOUND", "iCloud is not connected");
		return settings;
	};
	const openInFiles = () =>
		new NeoError(
			"UNAVAILABLE",
			"The iCloud archive is a folder of files: open it in Files",
		);

	return {
		kind: "icloud",
		config: Config as unknown as z.ZodType<ItemConfig>,
		// a first copy takes days and does not use the repository
		detached: true,

		list(): DriverItem[] {
			const row = d.account.store.get(ICLOUD_ITEM_ID);
			if (!row || !d.account.settings()) return [];
			const state = d.account.state();
			return [
				{
					id: ICLOUD_ITEM_ID,
					name: row.name,
					group: "cloud",
					enabled: row.enabled,
					own: ownScheduleOf(row),
					savedAt: row.updatedAt,
					links: {},
					signInNeeded: state.signIn !== null,
					// no names: the item view is read by API tokens and the Assistant; the names are on the iCloud page
					missing: skippedLine(state.lastRun?.skippedCount ?? 0),
				},
			];
		},

		runs: (query) => d.ledger.list(query, [ICLOUD_ITEM_ID]),

		points: async () => [],

		canRun: () =>
			d.account.settings() !== null &&
			d.account.state().signIn === null &&
			d.account.password() !== null,

		async start(_id, trigger, opts) {
			const settings = need();
			const plan = await planRun(d.folders, settings, d.account).catch(
				(error: unknown) => {
					if (error instanceof ICloudError)
						throw new NeoError("INVALID", error.message);
					throw error;
				},
			);
			assertICloudFree(d.jobs, plan.paths);
			const runId = randomUUID();
			const job = await d.jobs.start("icloud.sync", {
				runId,
				trigger,
				// only while the owner waits at the item's page is a verification code asked for
				interactive: opts?.interactive ?? trigger === "manual",
				...plan.params,
				immich: settings.immich !== null,
				// a run the owner starts at the screen needs no heads-up
				announce: trigger === "scheduled" && d.account.notifyBefore(),
			});
			d.ledger.start({
				id: runId,
				itemId: ICLOUD_ITEM_ID,
				kind: "backup",
				trigger,
				jobId: job.id,
			});
			return { jobId: job.id };
		},

		startFailed(_id, error) {
			d.ledger.record({
				itemId: ICLOUD_ITEM_ID,
				kind: "backup",
				trigger: "scheduled",
				result: "failed",
				error:
					error instanceof Error ? error.message : "The copy could not start",
			});
		},

		async restore() {
			throw openInFiles();
		},
		async deletePoint() {
			throw openInFiles();
		},
		async verify() {
			throw openInFiles();
		},

		async getConfig(): Promise<ItemConfig> {
			return { kind: "icloud", ...storedICloudSettings(need()) };
		},

		async setConfig() {
			// it has its own page: a change there asks for the password again and checks the folder
			throw new NeoError("INVALID", "Change this on the iCloud item's page");
		},

		// the generic switch asks for the backup repository, which this item does not use
		async setEnabled(_id, enabled) {
			need();
			d.account.store.update(ICLOUD_ITEM_ID, { enabled }, d.clock());
		},

		spaceTag: () => null,
	};
}
