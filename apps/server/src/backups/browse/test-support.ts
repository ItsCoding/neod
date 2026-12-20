import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type BackupItemView, bindKey } from "@neo/shared";
import type { JobImpl } from "../../jobs/service.js";
import { APP_COMPOSE } from "../docker/test-support.js";
import type { NeoBackupHooks } from "../items/drivers/neo.js";
import { type ItemsRig, itemsRig } from "../items/test-support.js";
import { createFilesRestoreJob } from "./files-restore.js";
import { attachBrowse } from "./index.js";
import type { BrowseService } from "./service.js";

/** Hooks of neo's own backup that know one snapshot (B2's real hooks need staging folders and a database). */
export function neoHooksFor(snapshotId: string, at: number): NeoBackupHooks {
	const no = async () => {
		throw new Error("not in this test");
	};
	return {
		start: no,
		restore: no,
		deletePoint: no,
		verify: no,
		points: async () => [
			{
				pointId: snapshotId,
				at,
				bytes: null,
				consistency: null,
				verifiedAt: null,
				snapshotId,
				folder: null,
			},
		],
	};
}

export interface BrowseRig extends ItemsRig {
	browse: BrowseService;
	/** Where the indexes go (`browseRig({ index: {} })`). */
	indexDir: string;
	/** What went wrong with an index (`browseRig({ index: {} })`). */
	indexErrors: [string, unknown][];
	/** A deployed stack `app` (volume `app_data`) with a backup that holds `/data/app_data/*` and the project folder; its item and point. */
	stackBackup(files?: Record<string, string>): Promise<{
		item: BackupItemView;
		pointId: string;
		snapshotId: string;
	}>;
	/**
	 * A deployed stack `app` that binds one folder (or one file: `single`), the bind mount switched on and backed up once. The
	 * backup holds `/data/_bind/<key>`.
	 */
	bindBackup(
		files: Record<string, string>,
		opts?: { single?: boolean },
	): Promise<{
		item: BackupItemView;
		pointId: string;
		snapshotId: string;
		/** The folder (or the file) on this host. */
		source: string;
		key: string;
	}>;
	/** A folder item over a folder with these files, backed up once. */
	folderBackup(
		name: string,
		files: Record<string, string>,
	): Promise<{ item: BackupItemView; dir: string; pointId: string }>;
}

/** The items rig with the browse module attached and the restore-of-files job registered. */
export async function browseRig(
	opts: { index?: { maxEntries?: number; maxBytes?: number } } = {},
): Promise<BrowseRig> {
	const r = await itemsRig();
	const errors: [string, unknown][] = [];
	const { rig, items } = r;
	rig.h.jobs.register(
		createFilesRestoreJob(() => rig.jobDeps) as JobImpl<unknown>,
	);
	rig.h.host.docker.runOnceStream = rig.restic.runOnceStream;
	const attached = attachBrowse({
		items,
		restic: rig.service,
		docker: rig.h.host.docker,
		jobs: rig.h.jobs,
		db: rig.h.db,
		clock: () => rig.h.now.value,
		zone: () => rig.zone.value,
		stacks: rig.h.service.store,
		projectDirOf: (row) => rig.h.service.layoutOf(row).projectDir,
		restoredRoot: r.restoredRoot,
		realpath: async (path) => r.links.get(path) ?? path,
		...(opts.index
			? {
					index: { dir: join(rig.h.dirs.base, "browse-index"), ...opts.index },
					onError: (what: string, error: unknown) => errors.push([what, error]),
				}
			: {}),
	});
	if (!attached) throw new Error("browse was not attached");
	const lastPoint = async (id: string) => {
		const points = await items.points(id);
		const first = points[0];
		if (!first?.snapshotId) throw new Error("no point");
		return { pointId: first.pointId, snapshotId: first.snapshotId };
	};
	return {
		...r,
		browse: attached.service,
		indexDir: join(rig.h.dirs.base, "browse-index"),
		indexErrors: errors,
		async stackBackup(files = {}) {
			await rig.deploy("app", APP_COMPOSE);
			rig.restic.synthVolumes = true;
			const { jobId } = await rig.service.runNow("app");
			await rig.done(jobId);
			const snap = rig.restic.repo?.snapshots.at(-1);
			if (!snap) throw new Error("no snapshot");
			// the volume holds more than the one file the fake gives it
			snap.files ??= new Map();
			for (const [path, text] of Object.entries(files))
				snap.files.set(path, Buffer.from(text));
			const item = items.list().find((i) => i.kind === "stack");
			if (!item) throw new Error("no stack item");
			return { item, ...(await lastPoint(item.id)) };
		},
		async bindBackup(files, opts = {}) {
			const source = join(
				rig.bindsDir,
				opts.single ? "conf/app.toml" : "media",
			);
			for (const [name, text] of Object.entries(files)) {
				const at = opts.single ? source : join(source, name);
				mkdirSync(dirname(at), { recursive: true });
				writeFileSync(at, text);
			}
			await rig.deploy(
				"app",
				`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${source}:/media\n`,
				["bind_outside_roots"],
			);
			await rig.service.setBinds("app", [{ source, enabled: true }]);
			const { jobId } = await rig.service.runNow("app");
			await rig.done(jobId);
			const item = items.list().find((i) => i.kind === "stack");
			if (!item) throw new Error("no stack item");
			return {
				item,
				source,
				key: bindKey(source),
				...(await lastPoint(item.id)),
			};
		},
		async folderBackup(name, files) {
			const dir = r.folder(name, files);
			const view = await items.createFolders({
				name,
				config: { kind: "host-folders", paths: [dir], excludes: [] },
			});
			const { jobId } = await items.runNow(view.id);
			await rig.done(jobId);
			return { item: view, dir, ...(await lastPoint(view.id)) };
		},
	};
}
