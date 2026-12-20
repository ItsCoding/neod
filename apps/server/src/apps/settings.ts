import { lstat, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { NeoError, NormalisedAbsolutePath } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { PATH_CHARS } from "../jobs/systemd-runner.js";

// The settings of the app builder (design section 5; setting keys `apps.root` and `apps.offload`): where new apps' sources go, and
// when idle apps are offloaded to which NFS share.

export const DEFAULT_OFFLOAD_DAYS = 7;
const MAX_OFFLOAD_DAYS = 365;

const ROOT_KEY = "apps.root";
const OFFLOAD_KEY = "apps.offload";

export const OffloadSettings = z.object({
	/** A configured NFS share, or null: nothing is offloaded. */
	share: z.string().nullable(),
	/** Idle days before an app is offloaded; 0 is never. */
	days: z.number().int().min(0).max(MAX_OFFLOAD_DAYS),
});
export type OffloadSettings = z.infer<typeof OffloadSettings>;

export interface AppsSettings {
	/** The folder new apps are made in; null is the default place (`<NEO_STACKS_ROOT>/.images`). */
	root: string | null;
	offload: OffloadSettings;
}

/** Stored as an object: a setting value is never null. */
const RootSetting = z.object({ path: z.string().nullable() });

const DEFAULT_OFFLOAD: OffloadSettings = {
	share: null,
	days: DEFAULT_OFFLOAD_DAYS,
};

const stored = (db: Db, key: string): unknown =>
	db.select().from(setting).where(eq(setting.key, key)).get()?.value;

/** What is stored over the defaults; anything stored that no longer validates falls back to them. */
export function readAppsSettings(db: Db): AppsSettings {
	const root = RootSetting.safeParse(stored(db, ROOT_KEY));
	const offload = OffloadSettings.safeParse(stored(db, OFFLOAD_KEY));
	return {
		root: root.success ? root.data.path : null,
		offload: offload.success ? offload.data : { ...DEFAULT_OFFLOAD },
	};
}

export interface AppsSettingsDeps {
	db: Db;
	clock(): number;
	/** `NEO_STACKS_ROOT`. */
	stacksRoot: string;
	/** `/mnt/neo`: the shares are folders of it. */
	mountRoot: string;
	/** The names of the configured NFS shares. */
	shares(): Promise<string[]>;
	/** Whether the first folder below the Stacks folder is the folder of a stack (an app folder must not be inside one). */
	isStackFolder(name: string): boolean;
	/** The folder is there, is not a link, and can be written the way the Files app writes there; throws the reason when not. */
	probe(dir: string): Promise<void>;
}

export interface AppsSettingsService {
	get(): AppsSettings;
	/** `apps.root` as the app service reads it. */
	appsRoot(): string | null;
	set(patch: {
		root?: string | null;
		offload?: OffloadSettings;
	}): Promise<AppsSettings>;
}

export function createAppsSettings(
	deps: AppsSettingsDeps,
): AppsSettingsService {
	const write = (key: string, value: unknown) =>
		deps.db
			.insert(setting)
			.values({ key, value, updatedAt: deps.clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: deps.clock() },
			})
			.run();

	async function checkShare(share: string): Promise<void> {
		if (!(await deps.shares()).includes(share))
			throw new NeoError("INVALID", `${share} is not a NAS share of neod`);
	}

	/** The folder to save: null for the default place. Throws what is wrong with the folder. */
	async function checkRoot(raw: string): Promise<string | null> {
		const parsed = NormalisedAbsolutePath.safeParse(raw);
		if (!parsed.success)
			throw new NeoError(
				"INVALID",
				"The app folder must be an absolute, plain path (no '..' or trailing '/').",
			);
		const root = parsed.data;
		const stacks = deps.stacksRoot;
		const mounts = deps.mountRoot;
		if (root === `${stacks}/.images`) return null;
		if (root === stacks)
			throw new NeoError(
				"INVALID",
				"The app folder must be a folder below the Stacks folder, not the Stacks folder itself.",
			);
		if (root.startsWith(`${stacks}/`)) {
			const first = root.slice(stacks.length + 1).split("/")[0] as string;
			// a dot folder holds neo's own things (`.images` is the default place and is refused below it: an app's folder would sit
			// inside another project's build context)
			if (first.startsWith("."))
				throw new NeoError(
					"INVALID",
					`The app folder cannot be inside ${first}, which neod keeps for itself; use a folder of your own below the Stacks folder.`,
				);
			// the folder is also written into the units of the archive jobs, which take a plain alphabet only
			if (!PATH_CHARS.test(root))
				throw new NeoError(
					"INVALID",
					"The app folder may only use letters, digits and . _ / @ : + -",
				);
			if (deps.isStackFolder(first))
				throw new NeoError(
					"INVALID",
					`${root} is inside the folder of the stack ${first}`,
				);
		} else if (root === mounts || root.startsWith(`${mounts}/`)) {
			// the NAS is where idle apps are offloaded to, never where an app lives (neo.service cannot write a share reliably)
			throw new NeoError("INVALID", NOT_LOCAL_MESSAGE);
		} else {
			throw new NeoError(
				"INVALID",
				"The app folder must be a folder below the Stacks folder.",
			);
		}
		await assertLocalFolder(root, mounts);
		try {
			await deps.probe(root);
		} catch (error) {
			throw new NeoError(
				"INVALID",
				error instanceof Error ? error.message : "The folder cannot be used",
			);
		}
		return root;
	}

	return {
		get: () => readAppsSettings(deps.db),
		appsRoot: () => readAppsSettings(deps.db).root,
		async set(patch) {
			// everything is checked before anything is written
			let root: string | null | undefined;
			if (patch.root !== undefined)
				root = patch.root === null ? null : await checkRoot(patch.root);
			let offload: OffloadSettings | undefined;
			if (patch.offload !== undefined) {
				const days = OffloadSettings.shape.days.safeParse(patch.offload.days);
				if (!days.success)
					throw new NeoError(
						"INVALID",
						`The days must be a whole number from 0 to ${MAX_OFFLOAD_DAYS} (0 is never).`,
					);
				if (patch.offload.share !== null) await checkShare(patch.offload.share);
				offload = { share: patch.offload.share, days: days.data };
			}
			if (root !== undefined) write(ROOT_KEY, { path: root });
			if (offload !== undefined) write(OFFLOAD_KEY, offload);
			return readAppsSettings(deps.db);
		},
	};
}

export const NOT_LOCAL_MESSAGE =
	"The app folder must be on this machine's own disk, not on a NAS share or a network file system. The NAS is only where idle apps are offloaded to (Settings, Docker, Apps).";

/** The `f_type` of `statfs` of the file systems that live on another machine (or, FUSE, may). */
const NETWORK_FS = new Set([
	0x6969, // NFS
	0xff534d42, // CIFS
	0xfe534d42, // SMB2
	0x517b, // SMB
	0x65735546, // FUSE (sshfs, rclone and the like)
	0x01021997, // 9p
	0x00c36400, // Ceph
	0x5346414f, // AFS
]);

/**
 * The folder is on this machine's own disk: not below the NAS mount root (`/mnt/neo`), not after links are resolved either, and its
 * file system is not a network one. A folder that does not exist yet is judged by the nearest one that does. Used when the setting is
 * saved and again when an app is made, because a share can be mounted over a folder afterwards.
 */
export async function assertLocalFolder(
	dir: string,
	mountRoot: string,
): Promise<void> {
	const under = (path: string) =>
		path === mountRoot || path.startsWith(`${mountRoot}/`);
	let near = dir;
	for (;;) {
		const found = await lstat(near).catch(() => null);
		if (found) break;
		const up = dirname(near);
		if (up === near) break;
		near = up;
	}
	const real = await realpath(near).catch(() => near);
	if (under(dir) || under(real))
		throw new NeoError("INVALID", NOT_LOCAL_MESSAGE);
	const stat = await statfs(near).catch(() => null);
	if (stat && NETWORK_FS.has(Number(stat.type) >>> 0))
		throw new NeoError("INVALID", NOT_LOCAL_MESSAGE);
}

/**
 * The probe of `apps.root`: the folder is a real folder (not a link, the same path after links are resolved) and a file can be
 * made and removed in it by neo itself. A folder neo cannot write is refused when it is set, not when the first app is made.
 */
export async function probeAppFolder(dir: string): Promise<void> {
	const info = await lstat(dir).catch(() => null);
	if (!info?.isDirectory())
		throw new Error(
			`${dir} is not a folder (it must exist, and not be a link)`,
		);
	if ((await realpath(dir)) !== dir)
		throw new Error(`${dir} goes through a link; use its real path`);
	const probe = `${dir}/.neo-probe-${process.pid}-${Date.now()}`;
	try {
		await writeFile(probe, "", { flag: "wx", mode: 0o600 });
	} catch {
		throw new Error(`neod cannot write in ${dir}`);
	} finally {
		await rm(probe, { force: true }).catch(() => {});
	}
}
