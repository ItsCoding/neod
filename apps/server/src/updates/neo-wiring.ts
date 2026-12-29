import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HelperClient } from "@neo/host";
import {
	NEO_UPDATE_PATHS,
	NeoHighestFile,
	type NeoUpdateKeyInfo,
	releaseArchOf,
	type UpdateChannel,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { createReleaseFeed, type ReleaseFeed } from "./feed.js";
import {
	listReleases,
	type ReleaseFolders,
	type RunningRelease,
	readRunningRelease,
	releaseRootOfModule,
} from "./releases.js";
import { NeoUpdateService } from "./service.js";
import {
	type KeyScope,
	loadReleaseKeys,
	type ReleaseKey,
} from "./signature.js";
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
	/** The release feed: GitHub by default on a real host, the mock host's in-process one when it brings its own. */
	feed?: (deps: {
		keys: () => Promise<ReleaseKey[]>;
		channel: () => UpdateChannel;
		running: () => { version: string; migrations: number };
		highest: () => Promise<string | null>;
	}) => ReleaseFeed | undefined;
	/** The keys this host trusts; default: the shipped folders and the dev-target folder, read as neo (no ownership rules). */
	keys?: () => Promise<ReleaseKey[]>;
	keyInfo?: () => Promise<NeoUpdateKeyInfo[]>;
	highest?: () => Promise<string | null>;
}

const KEY_SOURCES: {
	dir: string;
	scope: KeyScope;
	where: "shipped" | "host";
}[] = [
	{ dir: NEO_UPDATE_PATHS.keys, scope: "any", where: "shipped" },
	{
		dir: `${NEO_UPDATE_PATHS.keys}/nightly`,
		scope: "nightly",
		where: "shipped",
	},
	{ dir: NEO_UPDATE_PATHS.hostKeys, scope: "any", where: "host" },
];

/** The keys as files say. The helper applies the ownership rules as root; here the keys only serve the early look. */
async function readKeys(): Promise<ReleaseKey[]> {
	return loadReleaseKeys(KEY_SOURCES, null).catch(() => []);
}

async function readKeyInfo(): Promise<NeoUpdateKeyInfo[]> {
	const out: NeoUpdateKeyInfo[] = [];
	for (const source of KEY_SOURCES) {
		const keys = await loadReleaseKeys([source], null).catch(() => []);
		for (const k of keys)
			out.push({ id: k.id, name: k.name, scope: k.scope, where: source.where });
	}
	return out;
}

/** root's `highest.json` (0644); unreadable counts as "unknown": the helper reads it again and fails closed. */
async function readHighest(): Promise<string | null> {
	try {
		const text = await readFile(NEO_UPDATE_PATHS.highest, "utf8");
		return NeoHighestFile.parse(JSON.parse(text)).version;
	} catch {
		return null;
	}
}

/** Builds the service for the app. Without options it is a disabled one over temporary folders (tests, the mock host). */
export function createNeoUpdateService(opts: {
	db: Db;
	clock: () => number;
	helper: HelperClient;
	fallbackVersion: string;
	options?: NeoUpdateOptions;
	onError: (what: string, error: unknown) => void;
	/** Whether an auto-update run is going (the jobs service); no neod update starts meanwhile. */
	autoUpdateBusy?: () => boolean;
	/** A reason no update may start now (a hardware check runs), or null. */
	startBlocked?: () => string | null;
	/** A reason neod must not be restarted now (a disk is being set up), or null: no update and no rollback starts. */
	restartBlocked?: () => string | null;
	/** As in `NeoUpdateServiceDeps`, with the whole path of the copy. */
	leftBehind?: (dbCopy: string | null) => Promise<string | null>;
	hasDataDisks?: () => boolean;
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
	const keys = o.keys ?? readKeys;
	const keyInfo = o.keyInfo ?? readKeyInfo;
	const highest = o.highest ?? readHighest;
	// The feed and the service need each other (the channel is a setting the service owns): the service exists before the first look.
	let service: NeoUpdateService | undefined;
	const channel = (): UpdateChannel => service?.channel() ?? "release";
	const feed = enabled
		? (o.feed?.({ keys, channel, running: () => running, highest }) ??
			createReleaseFeed({
				fetch: (input, init) => fetch(input, init),
				keys,
				channel,
				running: () => running,
				highest,
				hostArch: releaseArchOf(process.arch),
				clock: opts.clock,
			}))
		: undefined;
	const uploads = new UpdateUploadStore({
		db: opts.db,
		dir,
		clock: opts.clock,
		running: () => running,
		installed: async () =>
			enabled ? (await listReleases(folders)).map((r) => r.version) : [],
		freeBytes: o.freeBytes,
		keys,
		highest,
	});
	const { leftBehind } = opts;
	const backupsDir =
		o.backupsDir ??
		(enabled ? NEO_UPDATE_PATHS.backups : join(temp, "backups"));
	service = new NeoUpdateService({
		feed,
		keys,
		keyInfo,
		highest,
		autoUpdateBusy: opts.autoUpdateBusy,
		startBlocked: opts.startBlocked,
		restartBlocked: opts.restartBlocked,
		...(leftBehind
			? {
					leftBehind: (copy) =>
						leftBehind(copy === null ? null : join(backupsDir, copy)),
				}
			: {}),
		hasDataDisks: opts.hasDataDisks,
		db: opts.db,
		clock: opts.clock,
		helper: opts.helper,
		uploads,
		running,
		folders,
		backupsDir,
		rootDir:
			o.rootDir ?? (enabled ? NEO_UPDATE_PATHS.root : join(temp, "root")),
		enabled,
		onError: opts.onError,
	});
	return service;
}
