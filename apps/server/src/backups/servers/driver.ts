import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
	type BackupItemKind,
	type GroupSchedule,
	type ItemConfig,
	itemTag,
	NeoError,
	RemoteBackupPath,
	type RestorePointView,
	type RestoreRequest,
	ServerContainerConfig,
	ServerFoldersConfig,
	ServerProjectConfig,
	serverInPlaceProblem,
	serverItemGroup,
} from "@neo/shared";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import type { JobService } from "../../jobs/service.js";
import { pointRun } from "../cleanup.js";
import { stampOf } from "../docker/service.js";
import { DumpsService } from "../dumps/service.js";
import type { DriverItem, ItemKindDriver } from "../items/kinds.js";
import type { ResticPort } from "../items/restic-port.js";
import type { RunLedger } from "../items/runs.js";
import { type ItemStore, ownScheduleOf } from "../items/store.js";
import { NO_PROJECT_DIR_TAG, serverPathOf } from "./manifest.js";
import { mirrorDirOf, stageDirOf } from "./mirror.js";
import type { ServersService } from "./service.js";
import {
	missingUnit,
	readMemory,
	removeMemory,
	seedCopied,
	shownUnit,
	stableName,
	storedUnit,
	writeMemory,
} from "./volumes.js";

// The kinds of items of other servers (B6): `server-folders` (folders picked in the remote browser), `server-project` (a compose
// project: its folder, volumes, bind mounts, commands and database dumps) and `server-container` (a container Compose did not start:
// the same without a folder, stopped and started by its own name). All are rows of `backup_item` whose `ref` is the server;
// the backup and the restore are the jobs of `jobs.ts`. A server that was removed leaves its items behind, switched off, with their
// backups: they can be browsed and downloaded, but nothing can run against a server that is not there.

const FoldersConfig = ServerFoldersConfig.extend({
	kind: z.literal("server-folders"),
});
const ProjectConfig = ServerProjectConfig.extend({
	kind: z.literal("server-project"),
});
const ContainerConfig = ServerContainerConfig.extend({
	kind: z.literal("server-container"),
});

const NO_ITEM = "No such server item";
// The rule for a server that was removed: its items stay in the list, switched off, with their backups, until the owner deletes an
// item by typing its name (`remove`, which also forgets its backups). Nothing can run against a server that is not there; a database
// dump can still be restored as a file, which needs no server. Browse and download of these backups work without the server too.
const GONE =
	"This server was removed, so nothing can be backed up from it or restored to it. Its backups are kept: look into them and download from them in Browse, or delete the item to forget them";
const DETECT_MS = 8000;

export interface ServerDriverDeps {
	db: Db;
	clock: () => number;
	zone: () => string;
	jobs: Pick<JobService, "start" | "get">;
	store: ItemStore;
	ledger: RunLedger;
	restic: ResticPort;
	servers: ServersService;
	/** The defaults of the group "folders and servers": the retention an item without its own schedule uses. */
	groupDefaults: () => GroupSchedule;
	/** `/var/lib/neo/restored`: dump files are restored below it (Files shows it). */
	restoredRoot: string;
	/** `/var/lib/neo/backups/mirror`. */
	mirrorRoot: string;
	/** Whether this host has rsync: resolves at once after the first look. */
	localRsync: () => Promise<boolean>;
	/** True once rsync is known to be missing on this host (what the scheduler may ask without waiting). */
	rsyncMissing: () => boolean;
}

const MISSING = "rsync is missing on this host, or older than 3.4.0";

/** What the server kinds add to the common driver: the item of a server that was removed is deleted by its owner. */
export interface ServerItems {
	remove(id: string, confirm: string): Promise<void>;
}

export function createServerItemDriver(
	kind: Extract<
		BackupItemKind,
		"server-folders" | "server-project" | "server-container"
	>,
	d: ServerDriverDeps,
): ItemKindDriver & ServerItems {
	const rowOf = (id: string) => {
		const row = d.store.get(id);
		if (!row || row.kind !== kind) throw new NeoError("NOT_FOUND", NO_ITEM);
		return row;
	};

	const serverOf = (id: string) => {
		const row = rowOf(id);
		const server = row.ref ? d.servers.find(row.ref) : undefined;
		if (!server) throw new NeoError("CONFLICT", GONE);
		if (!server.hostKey)
			throw new NeoError(
				"CONFLICT",
				"The host key of this server is not trusted yet; test the connection in the server's details",
			);
		return server;
	};

	const configOf = (
		id: string,
	): ServerFoldersConfig | ServerProjectConfig | ServerContainerConfig => {
		const schema =
			kind === "server-folders"
				? ServerFoldersConfig
				: kind === "server-container"
					? ServerContainerConfig
					: ServerProjectConfig;
		const parsed = schema.safeParse(rowOf(id).config);
		if (!parsed.success)
			throw new NeoError("INVALID", "The settings of this item cannot be read");
		return parsed.data;
	};

	const busy = (id: string) => {
		if (
			d.ledger.list({ itemId: id, results: ["running"], limit: 1 }).length > 0
		)
			throw new NeoError(
				"CONFLICT",
				"busy: this item has a backup or restore running",
			);
	};

	/** A folder of the restore area that is not there yet. */
	const freeFolder = (base: string): string => {
		let dir = join(d.restoredRoot, base);
		for (let n = 2; existsSync(dir); n += 1)
			dir = join(d.restoredRoot, `${base}-${n}`);
		return dir;
	};

	/**
	 * The owner saved the item: what was new has been looked at. `before` is what it was: what an item of the release before is
	 * taken to hold, so that what was just switched on is not.
	 */
	const seen = (
		id: string,
		before: ServerFoldersConfig | ServerProjectConfig | ServerContainerConfig,
	) => {
		const memory = seedCopied(readMemory(d.db, id), before);
		writeMemory(d.db, id, { ...memory, new: [], changes: null }, d.clock());
	};

	/** The dumps of a save, under the names they are stored by: Coolify may have renamed them since the page was opened. */
	const underStoredNames = (
		dumps: ServerProjectConfig["dumps"],
		stored: ServerProjectConfig["dumps"],
	): ServerProjectConfig["dumps"] =>
		dumps?.map((x) => ({
			...x,
			service:
				stored?.find((s) => stableName(s.service) === stableName(x.service))
					?.service ?? x.service,
		}));

	const retentionOf = (id: string) =>
		(ownScheduleOf(rowOf(id)) ?? d.groupDefaults()).retention;

	const pointOf = async (id: string, pointId: string) => {
		const snap = (await d.restic.snapshotsWithTag(itemTag(id))).find(
			(s) =>
				s.id === pointId || (pointId.length >= 8 && s.id.startsWith(pointId)),
		);
		if (!snap)
			throw new NeoError("NOT_FOUND", "That backup is not part of this item");
		return snap;
	};

	return {
		kind,
		config: (kind === "server-folders"
			? FoldersConfig
			: kind === "server-container"
				? ContainerConfig
				: ProjectConfig) as unknown as z.ZodType<ItemConfig>,

		list() {
			return d.store
				.byKind(kind)
				.filter((row) => row.ref)
				.map((row): DriverItem => {
					const newest = d.ledger.list({
						itemId: row.id,
						kinds: ["backup"],
						results: ["succeeded"],
						limit: 1,
					})[0];
					const missing = missingUnit(
						row.config as Record<string, unknown>,
						readMemory(d.db, row.id),
						newest?.startedAt,
					);
					return {
						id: row.id,
						name: row.name,
						group: serverItemGroup(row.ref as string),
						enabled: row.enabled,
						own: ownScheduleOf(row),
						savedAt: row.updatedAt,
						links: {},
						...(missing.all.length > 0 ? { missing: missing.all } : {}),
						...(missing.gone.length > 0 ? { missingGone: missing.gone } : {}),
					};
				});
		},

		runs(query) {
			return d.ledger.list(
				query,
				d.store.byKind(kind).map((r) => r.id),
			);
		},

		canRun(id) {
			const row = d.store.get(id);
			if (!row?.ref || !d.restic.configured() || d.rsyncMissing()) return false;
			const server = d.servers.find(row.ref);
			return server?.hostKey != null;
		},

		async points(id): Promise<RestorePointView[]> {
			rowOf(id);
			if (!d.restic.configured()) return [];
			return (await d.restic.snapshotsWithTag(itemTag(id))).map((s) => {
				const info = DumpsService.pointInfo(s.tags);
				return {
					pointId: s.id,
					at: s.time,
					bytes: s.bytes,
					consistency: null,
					verifiedAt: null,
					snapshotId: s.id,
					folder: null,
					...pointRun(s.tags),
					...(info.dumps.length > 0 ? { dumps: info.dumps } : {}),
					...(info.filesStopped ? { filesStopped: true } : {}),
					...(s.tags.includes(NO_PROJECT_DIR_TAG) ? { projectDir: false } : {}),
				};
			});
		},

		async start(id, trigger) {
			const row = rowOf(id);
			const server = serverOf(id);
			if (!(await d.localRsync())) throw new NeoError("UNAVAILABLE", MISSING);
			const config = configOf(id);
			busy(id);
			const { repoDir, image } = await d.restic.repoReady();
			const runId = crypto.randomUUID();
			const job = await d.jobs.start("server.backup", {
				itemId: row.id,
				runId,
				serverId: server.id,
				repoDir,
				image,
				mirrorRoot: d.mirrorRoot,
				retention: retentionOf(id),
				zone: d.zone(),
				trigger,
				config: { kind, ...config },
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
			// a dump restored as a file reads the backup only: it works for an item whose server was removed
			const fileDump = req.what.kind === "dump" && req.where !== "in-place";
			const removed = !row.ref || !d.servers.find(row.ref);
			const server = fileDump && removed ? null : serverOf(req.itemId);
			if (server && !(await d.localRsync()))
				throw new NeoError("UNAVAILABLE", MISSING);
			const config = configOf(row.id);
			const project = kind === "server-project";
			const container = kind === "server-container";
			const what = req.what;
			if (what.kind === "dump" && !project && !container)
				throw new NeoError(
					"INVALID",
					"Only a compose project or a container has database dumps",
				);
			if (what.kind === "volume" && !project && !container)
				throw new NeoError(
					"INVALID",
					"Only a compose project or a container has volumes",
				);
			if (what.kind === "project-dir" && !project)
				throw new NeoError(
					"INVALID",
					"Only a compose project has a project folder",
				);
			if (what.kind === "dump") {
				if (typeof req.where !== "string")
					throw new NeoError("INVALID", "Restore a dump as a file or load it");
				const load = req.where === "in-place";
				// loading replaces a database: the service's name is typed, and checked again here
				if (load && req.confirm !== what.service)
					throw new NeoError(
						"INVALID",
						`Type the name of the service, ${what.service}, to load the dump into its database`,
					);
			} else {
				if (req.where !== "copy" && req.where !== "in-place")
					throw new NeoError("INVALID", "Restore files as a copy or in place");
				// the safety rule of every restore over data: the item's full name, checked here and not trusted from the sheet
				if (req.where === "in-place" && req.confirm !== row.name)
					throw new NeoError(
						"INVALID",
						"Type the name of the item to restore over the current content",
					);
			}
			if (what.kind !== "dump" && req.where === "in-place") {
				// the folders the item names, or the ones picked in Browse: a system folder is only restored as a copy (the job checks
				// the folders of the backup itself once more)
				const named =
					what.kind === "paths"
						? what.paths.map((p) => serverPathOf(p) ?? p)
						: kind === "server-folders"
							? (config as ServerFoldersConfig).paths
							: what.kind === "project-dir" || what.kind === "whole"
								? [(config as ServerProjectConfig).projectDir?.path].filter(
										(p): p is string => p !== undefined,
									)
								: [];
				// moving a folder aside moves what the item leaves out with it: such an item is only restored as a copy
				if (
					kind === "server-folders" &&
					(config as ServerFoldersConfig).excludes.length > 0
				)
					throw new NeoError(
						"INVALID",
						"This item leaves parts out of its backups (exclude patterns), which an in-place restore would move aside as well. It can only be restored as a copy",
					);
				for (const path of named) {
					const problem = serverInPlaceProblem(path);
					if (problem) throw new NeoError("INVALID", `${path}: ${problem}`);
				}
			}
			const snap = await pointOf(row.id, req.pointId);
			busy(row.id);
			const { repoDir, image } = await d.restic.repoReady();
			const stamp = stampOf(d.clock(), d.zone());
			const runId = crypto.randomUUID();
			// a volume neod cannot place on the server any more is copied into a folder here
			const restoreDir =
				req.where === "copy" && (project || container)
					? freeFolder(`${row.id}-volumes-${stamp}`)
					: null;
			const common = {
				itemId: row.id,
				runId,
				serverId: server?.id ?? (row.ref as string),
				repoDir,
				image,
				mirrorRoot: d.mirrorRoot,
				snapshotId: snap.id,
				stamp,
				subject: container ? "container" : "project",
			};
			let params: Record<string, unknown>;
			if (what.kind === "dump") {
				// a container deployed again has another name: its older backups hold the dump under the one it had then
				const same = (name: string) =>
					stableName(name) === stableName(what.service);
				const stored = (config as ServerProjectConfig).dumps?.find((x) =>
					same(x.service),
				);
				if (!stored)
					throw new NeoError(
						"NOT_FOUND",
						`${what.service} is not a database of this item`,
					);
				const held = snap.tags
					.filter((t) => t.startsWith("dump:"))
					.map((t) => t.slice("dump:".length));
				const service = held.includes(what.service)
					? what.service
					: held.find(same);
				if (!service)
					throw new NeoError(
						"NOT_FOUND",
						`That backup holds no dump of ${what.service}`,
					);
				const mode = req.where === "in-place" ? "load" : "file";
				let destDir: string | null = null;
				if (mode === "file") {
					destDir = freeFolder(`${row.id}-${service}-dump-${stamp}`);
				}
				params = {
					...common,
					target: "copy",
					what: {
						kind: "dump",
						service,
						engine: stored.engine,
						mode,
						destDir,
					},
				};
			} else if (what.kind === "paths") {
				const paths: string[] = [];
				for (const path of what.paths) {
					const serverPath = serverPathOf(path);
					if (!serverPath)
						throw new NeoError(
							"INVALID",
							"That path is not in the copy of the server",
						);
					paths.push(serverPath);
				}
				params = {
					...common,
					restoreDir,
					target: req.where,
					what: { kind: "paths", paths },
				};
			} else if (what.kind === "volume")
				params = {
					...common,
					restoreDir,
					target: req.where,
					what: { kind: "volume", name: what.name },
				};
			else
				params = {
					...common,
					restoreDir,
					target: req.where,
					what:
						what.kind === "project-dir"
							? { kind: "project-dir" }
							: { kind: "whole" },
				};
			const job = await d.jobs.start("server.restore", params);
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

		// An item's backups are checked with the repository.
		async verify(id) {
			rowOf(id);
			return d.restic.verify();
		},

		async getConfig(id): Promise<ItemConfig> {
			const config = configOf(id);
			if (kind === "server-folders")
				return { kind: "server-folders", ...(config as ServerFoldersConfig) };
			const project = config as ServerProjectConfig & ServerContainerConfig;
			const row = rowOf(id);
			// what the server shows now (best effort: a server that does not answer shows what is stored)
			const asked = row.ref
				? kind === "server-container"
					? d.servers.databasesOfContainer(row.ref, project.container)
					: d.servers.databasesOf(row.ref, project.project)
				: null;
			const found = asked
				? await Promise.race([
						asked,
						new Promise<null>((resolve) => {
							setTimeout(() => resolve(null), DETECT_MS).unref();
						}),
					])
				: null;
			// a database Coolify deployed again is the same one under its new name
			const same = (a: string, b: string) => stableName(a) === stableName(b);
			const dumps = [...(project.dumps ?? [])].map((x) => ({
				...x,
				running: found
					? found.some(
							(f) => same(f.service, x.service) && f.container !== null,
						)
					: false,
			}));
			for (const db of found ?? [])
				if (!dumps.some((x) => same(x.service, db.service)))
					dumps.push({
						service: db.service,
						engine: db.engine,
						enabled: false,
						running: db.container !== null,
					});
			const shown = shownUnit(project, readMemory(d.db, id));
			if (kind === "server-container")
				return {
					kind: "server-container",
					...(shown as ServerContainerConfig),
					dumps,
				};
			return {
				kind: "server-project",
				...(shown as ServerProjectConfig),
				dumps,
			};
		},

		async setConfig(id, config) {
			const row = rowOf(id);
			if (config.kind !== kind)
				throw new NeoError(
					"INVALID",
					"That is not the configuration of this kind of item",
				);
			const { kind: _kind, ...rest } = config;
			if (kind === "server-folders") {
				const parsed = ServerFoldersConfig.parse(rest);
				// what was picked until now is what an item of the release before is taken to hold
				seen(id, configOf(id));
				d.store.update(
					id,
					{
						config: {
							paths: [...new Set(parsed.paths)],
							excludes: [...new Set(parsed.excludes)],
						},
					},
					d.clock(),
				);
				return;
			}
			if (kind === "server-container") {
				const sent = ServerContainerConfig.parse(rest);
				const before = configOf(id) as ServerContainerConfig;
				// a page opened before the container was deployed again still has its old name: the stored one stays
				if (stableName(sent.container) !== stableName(before.container))
					throw new NeoError(
						"INVALID",
						"The name of a container cannot change",
					);
				const next = {
					...sent,
					// a page that was not shown the commands does not write over them
					...(sent.withheld ? { commands: before.commands } : {}),
					container: before.container,
					...(sent.dumps
						? { dumps: underStoredNames(sent.dumps, before.dumps) }
						: {}),
				};
				for (const bind of next.bindMounts) RemoteBackupPath.parse(bind.source);
				const dumps = await d.servers.normaliseDumps(
					{ id: row.ref ?? "" },
					next,
					before.dumps,
				);
				d.store.update(
					id,
					{ config: storedUnit({ ...next, dumps }) },
					d.clock(),
				);
				seen(id, before);
				return;
			}
			const sent = ServerProjectConfig.parse(rest);
			const before = configOf(id) as ServerProjectConfig;
			const next = {
				...sent,
				...(sent.withheld ? { commands: before.commands } : {}),
				...(sent.dumps
					? { dumps: underStoredNames(sent.dumps, before.dumps) }
					: {}),
			};
			if (next.project !== before.project)
				throw new NeoError("INVALID", "The name of a project cannot change");
			for (const bind of next.bindMounts) RemoteBackupPath.parse(bind.source);
			const dumps = await d.servers.normaliseDumps(
				{ id: row.ref ?? "" },
				next,
				before.dumps,
			);
			d.store.update(id, { config: storedUnit({ ...next, dumps }) }, d.clock());
			seen(id, before);
		},

		/**
		 * Deletes the item of a server that was removed: the typed name is the safeguard. Its backups are forgotten (the repository
		 * gives the space back at its next weekly upkeep, as for every deleted backup), its copy of the server's files and its history
		 * of runs go with the row.
		 */
		async remove(id, confirm) {
			const row = rowOf(id);
			if (row.ref && d.servers.find(row.ref))
				throw new NeoError(
					"CONFLICT",
					"This server is still there: remove the server first, or change what it backs up in its details",
				);
			if (confirm !== row.name)
				throw new NeoError("INVALID", "Type the name of the item to delete it");
			busy(id);
			if (d.restic.configured()) {
				const tag = itemTag(id);
				const ids = (await d.restic.snapshotsWithTag(tag)).map((s) => s.id);
				if (ids.length > 0) await d.restic.forgetOfItem(tag, ids);
			}
			await rm(mirrorDirOf(d.mirrorRoot, id), { recursive: true, force: true });
			await rm(stageDirOf(d.mirrorRoot, id), { recursive: true, force: true });
			d.ledger.removeOfItem(id);
			removeMemory(d.db, id);
			d.store.remove(id);
		},

		async setEnabled(id, enabled) {
			rowOf(id);
			if (enabled) {
				serverOf(id);
				if (!d.restic.configured())
					throw new NeoError(
						"INVALID",
						"Set up the backup repository first (Backups › Storage)",
					);
			}
			d.store.update(id, { enabled }, d.clock());
		},
	};
}

/** The mirror folder of an item (for tests and for Storage). */
export const mirrorOf = (root: string, itemId: string): string =>
	mirrorDirOf(root, itemId);
