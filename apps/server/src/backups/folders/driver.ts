import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	type GroupSchedule,
	HostFoldersConfig,
	type ItemConfig,
	inPlaceRestoreProblem,
	itemTag,
	NeoError,
	type RestorePointView,
	type RestoreRequest,
} from "@neo/shared";
import { z } from "zod";
import type { JobService } from "../../jobs/service.js";
import { pointRun } from "../cleanup.js";
import { stampOf } from "../docker/service.js";
import type { DriverItem, ItemKindDriver } from "../items/kinds.js";
import type { ResticPort } from "../items/restic-port.js";
import type { RunLedger } from "../items/runs.js";
import { type ItemStore, ownScheduleOf } from "../items/store.js";
import { ASIDE_EXCLUDE } from "./aside.js";
import { HOST_MOUNT } from "./jobs.js";
import { checkHostFolder, hostFolderDenied, type RealPath } from "./paths.js";

// Folders of this host as backup items (kind `host-folders`): the rows are `backup_item`, the runs `backup_run`, the backup and the
// restore are the jobs of `jobs.ts`. Every path is checked when it is stored, before every run and before every restore.

const FoldersConfig = HostFoldersConfig.extend({
	kind: z.literal("host-folders"),
});

const MAX_ITEMS = 100;
const NO_ITEM = "No such folder item";

export interface FolderDriverDeps {
	clock: () => number;
	zone: () => string;
	jobs: Pick<JobService, "start" | "get">;
	store: ItemStore;
	ledger: RunLedger;
	restic: ResticPort;
	/** The defaults of the group "folders and servers": the retention an item without its own schedule uses. */
	groupDefaults: () => GroupSchedule;
	/** `/var/lib/neo/restored`: copies are made below it (Files shows it). */
	restoredRoot: string;
	/** Where a path really leads (tests give their own). */
	realpath?: RealPath;
	/** Something else is writing into one of these folders now (the iCloud copy). */
	writing?: (paths: string[]) => boolean;
}

/** What the folder kind adds to the common driver: the owner makes and removes these items himself. */
export interface FolderItems {
	create(name: string, config: HostFoldersConfig): Promise<string>;
	remove(id: string, confirm: string): Promise<void>;
}

export function createFolderDriver(
	d: FolderDriverDeps,
): ItemKindDriver & FolderItems {
	const denied = (): string[] => hostFolderDenied(d.restic.shareMount());

	const rowOf = (id: string) => {
		const row = d.store.get(id);
		if (!row || row.kind !== "host-folders")
			throw new NeoError("NOT_FOUND", NO_ITEM);
		return row;
	};

	const configOf = (id: string): HostFoldersConfig => {
		const parsed = HostFoldersConfig.safeParse(rowOf(id).config);
		if (!parsed.success)
			throw new NeoError("INVALID", "The folders of this item cannot be read");
		return parsed.data;
	};

	/** Every path checked against the shared rule and where it leads; the paths as given, without duplicates. */
	const validate = async (
		config: HostFoldersConfig,
	): Promise<HostFoldersConfig> => {
		const paths = [...new Set(config.paths)];
		for (const path of paths) await checkHostFolder(path, denied(), d.realpath);
		return { paths, excludes: [...new Set(config.excludes)] };
	};

	const busy = (id: string, paths: string[]) => {
		if (d.writing?.(paths))
			throw new NeoError(
				"CONFLICT",
				"busy: iCloud is writing into this folder",
			);
		if (
			d.ledger.list({ itemId: id, results: ["running"], limit: 1 }).length > 0
		)
			throw new NeoError(
				"CONFLICT",
				"busy: this item has a backup or restore running",
			);
	};

	const retentionOf = (id: string) =>
		(ownScheduleOf(rowOf(id)) ?? d.groupDefaults()).retention;

	return {
		kind: "host-folders",
		config: FoldersConfig as unknown as z.ZodType<ItemConfig>,

		list() {
			return d.store.byKind("host-folders").map(
				(row): DriverItem => ({
					id: row.id,
					name: row.name,
					group: "this-host",
					enabled: row.enabled,
					own: ownScheduleOf(row),
					savedAt: row.updatedAt,
					links: {},
				}),
			);
		},

		runs(query) {
			return d.ledger.list(
				query,
				d.store.byKind("host-folders").map((r) => r.id),
			);
		},

		canRun() {
			return d.restic.configured();
		},

		async points(id): Promise<RestorePointView[]> {
			rowOf(id);
			if (!d.restic.configured()) return [];
			return (await d.restic.snapshotsWithTag(itemTag(id))).map((s) => ({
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

		async start(id, trigger) {
			rowOf(id);
			const config = await validate(configOf(id));
			busy(id, config.paths);
			const { repoDir, image } = await d.restic.repoReady();
			const runId = crypto.randomUUID();
			const job = await d.jobs.start("folder.backup", {
				itemId: id,
				runId,
				repoDir,
				image,
				denied: denied(),
				paths: config.paths,
				excludes: config.excludes,
				retention: retentionOf(id),
				zone: d.zone(),
				trigger,
			});
			d.ledger.start({
				id: runId,
				itemId: id,
				kind: "backup",
				trigger,
				jobId: job.id,
			});
			return { jobId: job.id };
		},

		startFailed(id, error) {
			d.ledger.record({
				itemId: id,
				kind: "backup",
				trigger: "scheduled",
				result: "failed",
				error:
					error instanceof Error ? error.message : "The backup could not start",
			});
		},

		async restore(req: RestoreRequest) {
			const row = rowOf(req.itemId);
			if (req.what.kind === "paths")
				throw new NeoError(
					"UNAVAILABLE",
					"Restoring single files is not available yet",
				);
			if (req.what.kind !== "whole")
				throw new NeoError("INVALID", "Folders are restored whole");
			if (req.where !== "copy" && req.where !== "in-place")
				throw new NeoError("INVALID", "Restore folders as a copy or in place");
			const inPlace = req.where === "in-place";
			// the safety rule of every restore over data: the item's full name, checked here and not trusted from the sheet
			if (inPlace && req.confirm !== row.name)
				throw new NeoError(
					"INVALID",
					"Type the name of the item to restore over the current content",
				);
			const snap = (await d.restic.snapshotsWithTag(itemTag(row.id))).find(
				(s) =>
					s.id === req.pointId ||
					(req.pointId.length >= 8 && s.id.startsWith(req.pointId)),
			);
			if (!snap)
				throw new NeoError("NOT_FOUND", "That backup is not part of this item");
			// the folders of the snapshot, as host paths: each must be allowed now, wherever it leads today
			const paths: string[] = [];
			for (const p of snap.paths) {
				if (!p.startsWith(`${HOST_MOUNT}/`))
					throw new NeoError(
						"INVALID",
						"That backup holds a path that is not a folder of this host",
					);
				paths.push(p.slice(HOST_MOUNT.length));
			}
			if (paths.length === 0)
				throw new NeoError("INVALID", "That backup holds nothing to restore");
			for (const path of paths)
				await checkHostFolder(path, denied(), d.realpath);
			if (inPlace) {
				// Over the live folders only where the item says so today; anything else is made as a copy to look at first.
				const mine = configOf(row.id).paths;
				for (const path of paths)
					if (!mine.some((m) => path === m || path.startsWith(`${m}/`)))
						throw new NeoError(
							"INVALID",
							`${path} is no longer part of this item; restore it as a copy`,
						);
				// folders a restore in place could damage (system folders, mount points, parts a backup leaves out) are only restored as a copy
				for (const path of paths) {
					const problem = inPlaceRestoreProblem(path, denied());
					if (problem) throw new NeoError("INVALID", `${path}: ${problem}`);
				}
				const left = snap.excludes.find((e) => e !== ASIDE_EXCLUDE);
				if (left !== undefined)
					throw new NeoError(
						"INVALID",
						`This backup leaves out ${left}; restore it as a copy`,
					);
			}
			busy(row.id, paths);
			const { repoDir, image } = await d.restic.repoReady();
			const stamp = stampOf(d.clock(), d.zone());
			let destDir = join(d.restoredRoot, `${row.id}-${stamp}`);
			for (let n = 2; existsSync(destDir); n += 1)
				destDir = join(d.restoredRoot, `${row.id}-${stamp}-${n}`);
			// a copy is written into neo's restore area, on the disk that holds neo's database: it must fit beside the reserve
			// (the job asks again before it writes)
			if (!inPlace) await d.restic.assertCopyRoom(snap.id, snap.paths, destDir);
			const runId = crypto.randomUUID();
			const job = await d.jobs.start("folder.restore", {
				itemId: row.id,
				runId,
				repoDir,
				image,
				denied: denied(),
				snapshotId: snap.id,
				paths,
				target: req.where,
				destDir,
				stamp,
			});
			d.ledger.start({
				id: runId,
				itemId: row.id,
				kind: "restore",
				trigger: "manual",
				jobId: job.id,
			});
			return { jobId: job.id };
		},

		async deletePoint(id, pointId) {
			rowOf(id);
			await d.restic.forgetOfItem(itemTag(id), [pointId]);
		},

		// A folder item's backups are checked with the repository.
		async verify(id) {
			rowOf(id);
			return d.restic.verify();
		},

		async getConfig(id): Promise<ItemConfig> {
			return { kind: "host-folders", ...configOf(id) };
		},

		async setConfig(id, config) {
			rowOf(id);
			if (config.kind !== "host-folders")
				throw new NeoError(
					"INVALID",
					"That is not the configuration of host folders",
				);
			const { kind: _kind, ...rest } = config;
			d.store.update(id, { config: await validate(rest) }, d.clock());
		},

		async create(name, config) {
			if (d.store.byKind("host-folders").length >= MAX_ITEMS)
				throw new NeoError("INVALID", `At most ${MAX_ITEMS} folder items`);
			const checked = await validate(config);
			const id = `fld-${randomBytes(6).toString("hex")}`;
			d.store.insert({
				id,
				kind: "host-folders",
				name,
				config: checked,
				now: d.clock(),
			});
			return id;
		},

		async remove(id, confirm) {
			const row = rowOf(id);
			if (confirm !== row.name)
				throw new NeoError("INVALID", "Type the name of the item to remove it");
			busy(id, []);
			// its backups stay in the repository until they are deleted there; the item and its history of runs go
			d.ledger.removeOfItem(id);
			d.store.remove(id);
		},
	};
}
