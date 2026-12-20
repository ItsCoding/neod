import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HelperClient } from "@neo/host";
import { NEO_UPDATE_PATHS } from "@neo/shared";
import type { Db } from "../db/open.js";
import {
	listReleases,
	type ReleaseFolders,
	type RunningRelease,
	readRunningRelease,
	releaseRootOfModule,
} from "./releases.js";
import { NeoUpdateService } from "./service.js";
import { UpdateUploadStore } from "./upload.js";

/** What `main` sets for neo's self-update (`AppDeps.neoUpdate`); every part has the production place as its default. */
export interface NeoUpdateOptions {
	/** Only a real host with the root helper can update itself; the mock host and tests leave it off. */
	enabled?: boolean;
	/** `/var/lib/neo/updates`: the upload and `pending.tar.gz`. */
	dir?: string;
	/** `/var/lib/neo/backups`: the copies of the database. */
	backupsDir?: string;
	/** `/var/lib/neo-update`: root's `status.json` and `install.log`. */
	rootDir?: string;
	folders?: ReleaseFolders;
	running?: RunningRelease;
	freeBytes?: (dir: string) => Promise<number>;
}

/** Builds the service for the app. Without options it is a disabled one over temporary folders (tests, the mock host). */
export function createNeoUpdateService(opts: {
	db: Db;
	clock: () => number;
	helper: HelperClient;
	fallbackVersion: string;
	options?: NeoUpdateOptions;
	onError: (what: string, error: unknown) => void;
}): NeoUpdateService {
	const o = opts.options ?? {};
	const enabled = o.enabled ?? false;
	const temp = join(tmpdir(), `neo-update-${process.pid}`);
	const dir =
		o.dir ?? (enabled ? NEO_UPDATE_PATHS.uploads : join(temp, "updates"));
	const folders: ReleaseFolders = o.folders ?? {
		releasesDir: NEO_UPDATE_PATHS.releases,
		currentLink: "/opt/neo/current",
	};
	const running =
		o.running ??
		readRunningRelease(
			releaseRootOfModule(),
			opts.fallbackVersion,
			fileURLToPath(
				new URL("../../drizzle/meta/_journal.json", import.meta.url),
			),
		);
	const uploads = new UpdateUploadStore({
		db: opts.db,
		dir,
		clock: opts.clock,
		running: () => running,
		installed: async () =>
			enabled ? (await listReleases(folders)).map((r) => r.version) : [],
		freeBytes: o.freeBytes,
	});
	return new NeoUpdateService({
		db: opts.db,
		clock: opts.clock,
		helper: opts.helper,
		uploads,
		running,
		folders,
		backupsDir:
			o.backupsDir ??
			(enabled ? NEO_UPDATE_PATHS.backups : join(temp, "backups")),
		rootDir:
			o.rootDir ?? (enabled ? NEO_UPDATE_PATHS.root : join(temp, "root")),
		enabled,
		onError: opts.onError,
	});
}
