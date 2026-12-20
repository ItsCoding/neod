import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import type { VmDriver } from "@neo/host";
import {
	isNasPool,
	type Machine,
	MOUNT_ROOT,
	type MountName,
	NAS_UNSET,
	type NasEntry,
	type NasMount,
	type NasPoolName,
	NasSetting,
	NeoError,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { within } from "../storage/browse.js";
import type { InUseCheck, StorageService } from "../storage/service.js";
import type { ListOptions, NasVolume } from "./library.js";

/** Shares are mounted here, by neo-helper (4.2a); the NAS folders below are folders on those shares. */
export const NAS_ROOTS = [MOUNT_ROOT];
/** Never a NAS folder, whatever the root: neo's own state and libvirt's images. */
export const NAS_FORBIDDEN = ["/var/lib/neo", "/var/lib/libvirt"];
/** XML and shell significant characters: a folder with one in its name is not offered. */
const REFUSED_CHARS = /[<>&"'`$\\]/;
/** At most this many subfolders become pools; the first ones by name. */
export const MAX_SUBFOLDERS = 32;
/** Pools are re-read and subfolders re-listed this often (and on an explicit refresh), never in the disk guard. */
export const NAS_REFRESH_MS = 600_000;
const REFRESH_DEADLINE_MS = 60_000;

export interface NasRules {
	/** Replaces `NAS_ROOTS` (tests). */
	roots?: string[];
	/** Replaces `NAS_FORBIDDEN` (tests). */
	forbidden?: string[];
}

const invalid = (message: string): never => {
	throw new NeoError("INVALID", message);
};

const isUnder = (path: string, base: string): boolean =>
	path.startsWith(`${base}/`);

/** The path as the schema has it, or INVALID. */
function normalised(path: string): string {
	const parsed = NormalisedAbsolutePath.safeParse(path);
	if (!parsed.success || REFUSED_CHARS.test(path))
		return invalid("The folder must be an absolute path without '..'");
	return parsed.data;
}

/**
 * Confirms that `path` is a real directory below an allowed root (`/mnt/neo/<mount>/...`): absolute and normalised, no
 * symlink anywhere in it (its `realpath` is the path itself), readable by neo, below the root (not the root itself),
 * not inside neo's state or libvirt's images. Returns the path. Used for the folder a disk export writes into; the ISO
 * folder itself is confined by the storage service.
 */
export async function validateNasPath(
	path: string,
	rules: NasRules = {},
): Promise<string> {
	const roots = rules.roots ?? NAS_ROOTS;
	const forbidden = rules.forbidden ?? NAS_FORBIDDEN;
	const clean = normalised(path);
	if (!roots.some((root) => isUnder(clean, root)))
		invalid(`The folder must be below ${roots.join(", ")}`);
	if (forbidden.some((bad) => clean === bad || isUnder(clean, bad)))
		invalid("That folder cannot be used for images");
	let real: string;
	try {
		real = await realpath(clean);
	} catch {
		return invalid("That folder does not exist");
	}
	if (real !== clean)
		invalid("The folder must not be, or go through, a symbolic link");
	if (!(await stat(clean)).isDirectory()) invalid("That is not a folder");
	try {
		await access(clean, constants.R_OK | constants.X_OK);
	} catch {
		invalid("neod cannot read that folder");
	}
	return clean;
}

/** `neo-nas-<first 8 hex of sha256(path of the subfolder relative to its share)>`. Stable for a folder. */
export const subfolderPool = (relativePath: string): NasPoolName =>
	`neo-nas-${createHash("sha256").update(relativePath).digest("hex").slice(0, 8)}`;

/** Code unit order: the same on every host and in every locale. */
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const KEY = "nas";

/** The part of the storage service the NAS folders need. */
export type NasStorage = Pick<
	StorageService,
	"confinedDir" | "browse" | "degraded" | "registerUser" | "onChange" | "list"
>;

export interface NasServiceOptions {
	db: Db;
	driver: Pick<VmDriver, "setNasPools" | "pools" | "volumes" | "get">;
	clock: () => number;
	/** The machines to look at for images in a CD drive. */
	machines: () => Pick<Machine, "name">[];
	storage: NasStorage;
	/** Period of the background re-read (tests shorten it). */
	refreshMs?: number;
	/** How long one pool may take to be re-read. */
	refreshDeadlineMs?: number;
	onError?: (what: string, error: unknown) => void;
}

interface Dir {
	pool: NasPoolName;
	path: string;
}

/**
 * The ISO folder on a mounted NAS share (2c.8). The setting is a share, a folder on it and a switch for subfolders; the
 * libvirt pools follow it: `neo-nas` over the folder and, with the switch, `neo-nas-<hex>` over each direct subfolder
 * (hidden and symlinked ones are left out, at most 32). Every path comes from the storage service's confinement, never
 * from the request. Pools are only re-read on an explicit refresh and every ten minutes. A share that does not answer
 * keeps the pools as they are and makes the library show their images as unavailable.
 */
export class NasService {
	private chain: Promise<unknown> = Promise.resolve();
	/** The NAS files of the last listing that read the pools; shown, marked unavailable, while the share is silent. */
	private cache: NasVolume[] = [];
	private timer: ReturnType<typeof setInterval> | undefined;
	private unsubscribe: (() => void)[] = [];

	constructor(private readonly opts: NasServiceOptions) {}

	// ---- the setting ----

	async get(): Promise<NasSetting> {
		const row = this.opts.db
			.select()
			.from(setting)
			.where(eq(setting.key, KEY))
			.get();
		const stored = NasSetting.safeParse(row?.value);
		// A setting of the 2b.2 shape (`{ path }`) is not a share: the ISO folder is unset until the owner picks one.
		return stored.success ? stored.data : NAS_UNSET;
	}

	/** Sets (or, with `mount: null`, clears) the ISO folder. Pools of the old folder are removed, their files never touched. */
	set(input: NasSetting): Promise<NasSetting> {
		return this.serial(async () => {
			const next = NasSetting.parse(input.mount === null ? NAS_UNSET : input);
			const dirs = next.mount === null ? [] : await this.plan(next);
			await this.guardRemoval(dirs);
			await this.opts.driver.setNasPools(dirs);
			this.save(next);
			return next;
		});
	}

	/** The folder exports go to, proven to be a real folder on the share; null while no folder is set. */
	async folder(): Promise<string | null> {
		const current = await this.get();
		if (current.mount === null) return null;
		return this.opts.storage.confinedDir(current.mount, current.folder);
	}

	/** The shares, for the picker (the same list as Disk > NAS shares, readable with the NAS feature alone). */
	shares(): Promise<NasMount[]> {
		return this.opts.storage.list();
	}

	/** Folders and image files of `<share>/<rel>` for the folder picker. */
	browse(name: MountName, rel: string): Promise<NasEntry[]> {
		return this.opts.storage.browse(name, rel);
	}

	// ---- availability ----

	/** Whether the share behind the ISO folder is known not to answer. */
	async unavailable(): Promise<boolean> {
		const { mount } = await this.get();
		return mount !== null && this.opts.storage.degraded(mount);
	}

	/** Refuses a NAS image while its share does not answer: qemu would block on a hung NFS read. */
	async assertImageAvailable(pool: string): Promise<void> {
		if (!isNasPool(pool)) return;
		if (await this.unavailable())
			throw new NeoError(
				"UNAVAILABLE",
				"The NAS share does not answer; its images cannot be used now",
			);
	}

	// ---- keeping the pools in step ----

	/** The explicit library refresh: re-lists the subfolders and re-reads every NAS pool. */
	refresh(): Promise<void> {
		return this.serial(() => this.reconcile(true));
	}

	start(): void {
		const { storage, refreshMs = NAS_REFRESH_MS } = this.opts;
		this.unsubscribe.push(storage.registerUser(this.inUse));
		// A share that comes back brings its pools back.
		this.unsubscribe.push(
			storage.onChange((mount) => {
				if (mount.status.state !== "mounted") return;
				void this.get().then((s) => {
					if (s.mount === mount.spec.name)
						void this.serial(() => this.reconcile(false)).catch(
							this.report("reconcile"),
						);
				});
			}),
		);
		void this.serial(() => this.reconcile(true)).catch(this.report("start"));
		this.timer = setInterval(() => {
			void this.serial(() => this.reconcile(true)).catch(
				this.report("refresh"),
			);
		}, refreshMs);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		for (const off of this.unsubscribe.splice(0)) off();
	}

	// ---- inside ----

	private readonly report = (what: string) => (error: unknown) =>
		this.opts.onError?.(`nas ${what}`, error);

	/** Runs one change at a time: the setting, the timer and a returning share never interleave. */
	private serial<T>(run: () => Promise<T>): Promise<T> {
		const result = this.chain.then(run, run);
		this.chain = result.catch(() => {});
		return result;
	}

	private save(value: NasSetting): void {
		const now = this.opts.clock();
		this.opts.db
			.insert(setting)
			.values({ key: KEY, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
	}

	/**
	 * The pools the setting wants: the folder, and its direct subfolders. The share is asked first (a share that does not
	 * answer is UNAVAILABLE) and each path is the storage service's confined real path, so a symlink never becomes a pool.
	 */
	private async plan(wanted: NasSetting): Promise<Dir[]> {
		const { storage } = this.opts;
		const mount = wanted.mount as MountName;
		const base = await storage.confinedDir(mount, wanted.folder);
		const dirs: Dir[] = [{ pool: "neo-nas", path: base }];
		if (!wanted.includeSubfolders) return dirs;
		const names = (await storage.browse(mount, wanted.folder))
			.filter((e) => e.dir)
			.map((e) => e.name)
			.sort(byName)
			.slice(0, MAX_SUBFOLDERS);
		for (const name of names) {
			const rel = wanted.folder === "" ? name : `${wanted.folder}/${name}`;
			const pool = subfolderPool(rel);
			if (dirs.some((d) => d.pool === pool)) continue;
			try {
				dirs.push({ pool, path: await storage.confinedDir(mount, rel) });
			} catch {
				// A symlink, a folder that vanished or a share that stopped answering: not offered.
			}
		}
		return dirs;
	}

	/** A pool that goes away, or changes folder, must not hold an image that a machine uses. */
	private async guardRemoval(dirs: Dir[]): Promise<void> {
		const keep = new Set(dirs.map((d) => `${d.pool}\0${d.path}`));
		const gone = new Set(
			(await this.opts.driver.pools())
				.filter((p) => isNasPool(p.name) && !keep.has(`${p.name}\0${p.path}`))
				.map((p) => p.name),
		);
		if (gone.size === 0) return;
		const using = await this.machinesUsing((pool) => gone.has(pool));
		if (using.length > 0)
			throw new NeoError(
				"CONFLICT",
				`Eject the NAS images from ${using.join(", ")} first`,
			);
	}

	/** The machines with an image of these pools in a CD drive. Reads the machines only, never the files of a share. */
	private async machinesUsing(
		inPool: (pool: string) => boolean,
	): Promise<string[]> {
		const using = new Set<string>();
		for (const { name } of this.opts.machines()) {
			const detail = await this.opts.driver.get(name).catch(() => null);
			if (detail?.cdroms.some((cd) => cd.image && inPool(cd.image.pool)))
				using.add(name);
		}
		return [...using];
	}

	/** What `listIsos` needs: the share's state, and the cache that stands in for the files while it does not answer. */
	async listOptions(): Promise<ListOptions> {
		return {
			nasUnavailable: await this.unavailable(),
			nasCache: this.cache,
			onNasVolumes: (volumes) => {
				this.cache = volumes;
			},
		};
	}

	/** The share is only unmounted or removed while no machine holds one of its images. */
	private readonly inUse: InUseCheck = async (share) => {
		const current = await this.get();
		if (current.mount !== share) return [];
		const using = await this.machinesUsing(isNasPool);
		return using.length > 0
			? [`${using.join(", ")} has an image of it in a CD drive`]
			: ["the ISO folder is on it"];
	};

	/** Brings the pools in line with the setting and, when asked, re-reads them. A share that does not answer changes nothing. */
	private async reconcile(refresh: boolean): Promise<void> {
		const current = await this.get();
		if (current.mount === null) {
			// Nothing wanted: a pool left by an older setting goes (files never touched).
			await this.opts.driver.setNasPools([]);
			return;
		}
		let dirs: Dir[];
		try {
			dirs = await this.plan(current);
		} catch (error) {
			if (error instanceof NeoError) return;
			throw error;
		}
		await this.opts.driver.setNasPools(dirs);
		if (!refresh) return;
		// libvirt stats every file of the folder; a share that stops answering now must not hold the queue.
		for (const { pool } of dirs)
			await within(
				this.opts.driver.volumes(pool, { refresh: true }),
				this.opts.refreshDeadlineMs ?? REFRESH_DEADLINE_MS,
			).catch(this.report(`refresh ${pool}`));
	}
}
