import { existsSync } from "node:fs";
import {
	lstat,
	mkdir,
	mkdtemp,
	readlink,
	realpath,
	rename,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { DATA_DISKS_ROOT, type DropSettings, NeoError } from "@neo/shared";
import { PB_CONF } from "../../preboot/paths.js";
import { readPrebootConfig } from "../../preboot-host/config.js";
import type { StorageService } from "../../storage/service.js";
import { DropError } from "../errors.js";
import { FilesClient } from "./client.js";
import { idOf } from "./protocol.js";
import { FilesServer } from "./server.js";
import { ROOT_ID_FILE, STAGING_ID_FILE } from "./startup.js";

// Where neo works out which two folders the Drop file process must see (the Drop root of the chosen target, and the staging
// folder), and how it points the process at them. Everything here that touches the folders themselves lives in this directory:
// the rest of the Drop module has no file system calls of its own.

/** Where Drop keeps its files when the owner has not chosen a NAS share. */
export const DEFAULT_LOCAL_ROOT = "/var/lib/neo/drop";
/** Present when the state lock (LUKS state volume) is set up: `/var/lib/neo` is then on the encrypted volume. */
export const STATE_LOCK_CONF = "/etc/neo/state-lock.conf";
/** The folder the state lock encrypts. */
export const DEFAULT_STATE_ROOT = "/var/lib/neo";
/** neo's runtime folder for Drop (the unit of neo-drop-public also uses it). */
export const DEFAULT_RUN_DIR = "/run/neo-drop";
export const FILES_UNIT = "neo-drop-files.service" as const;

export interface DropRoot {
	path: string;
	/** Whether the folder lies inside the encrypted state. */
	encrypted: boolean;
	kind: "local" | "nas" | "disk";
}

/** The data disk the owner chose for Drop. */
export type DropDiskTarget = Omit<
	Extract<DropSettings["target"], { kind: "disk" }>,
	"kind"
>;

/** The data disks, as Drop needs them. */
export interface DropDisks {
	/**
	 * The chosen disk, with Drop's folder made on it. UNAVAILABLE, with a sentence that names the disk, when it is away, cannot be
	 * written to, or is not the one at its place any more.
	 */
	ready(target: DropDiskTarget): Promise<{
		name: string;
		/** Where the disk is mounted, and Drop's folder there. */
		mount: string;
		folder: string;
		encrypted: boolean;
		/** Changes each time the disk was away: the file process still holds the disk as it was before. */
		since: string;
	}>;
}

/** What the file process serves: the root as neo describes it, the real path of the root and the real path of staging. */
export interface Placed {
	client: FilesClient;
	root: DropRoot;
	/** The staging folder on the host (real path). neo only uses it to name staged paths; the file process does the I/O. */
	staging: string;
}

export interface FilesPlacement {
	/** The file process is serving the current target's folders, or this throws (UNAVAILABLE: "storage starting"). */
	ensure(): Promise<Placed>;
	/** The data disk with the Drop folder is away, or is no longer Drop's: nothing here may hold on to it. */
	letGo(): Promise<void>;
	close(): Promise<void>;
}

const forbidden = (message: string) => new DropError("forbidden", message);

export interface TargetResolverDeps {
	settings: () => DropSettings;
	storage: Pick<StorageService, "ensureMounted" | "pathOf">;
	disks?: DropDisks;
	localRoot?: string;
	stagingRoot?: string;
	stateRoot?: string;
	stateLockConf?: string;
	/** Preboot encryption: /etc/neo/preboot.conf. The whole root file system is encrypted then, not only /var/lib/neo. */
	prebootConf?: string;
	/** Where it is said what is wrong on a data disk. */
	log?: (message: string, detail?: Record<string, unknown>) => void;
	/** The device of a path (`stat().dev`); tests replace it. */
	deviceOf?: (path: string) => Promise<number>;
}

export interface ResolvedTarget {
	root: DropRoot;
	/** The real path of the Drop root. */
	realRoot: string;
	/** The real path of the staging folder. */
	staging: string;
	/** For a data disk: see `DropDisks.since`. */
	since?: string;
}

/**
 * Works out where the Drop root is. A NAS share that does not answer is UNAVAILABLE; on a NAS the path is the real one and is
 * proven to lie inside the share without a link in the way (other machines write to a share). Staging is a local folder for
 * every target (a NAS is only written when an upload is committed).
 */
export class TargetResolver {
	constructor(private readonly deps: TargetResolverDeps) {}

	/**
	 * Preboot encryption is configured (a valid /etc/neo/preboot.conf) and `path` is on the root file system's device. A config that
	 * cannot be read is "no": this flag only claims that the files are encrypted, so a doubt never says yes.
	 */
	private async onEncryptedRoot(path: string): Promise<boolean> {
		try {
			if ((await readPrebootConfig(this.deps.prebootConf ?? PB_CONF)) === null)
				return false;
			const deviceOf =
				this.deps.deviceOf ?? (async (p: string) => (await stat(p)).dev);
			return (await deviceOf(path)) === (await deviceOf("/"));
		} catch {
			return false;
		}
	}

	async resolve(): Promise<ResolvedTarget> {
		const staging = await this.stagingBase();
		const target = this.deps.settings().target;
		if (target.kind === "nas") {
			await this.deps.storage.ensureMounted(target.share);
			const shareReal = await realpath(this.deps.storage.pathOf(target.share));
			const parts = target.subdir.split("/").filter((part) => part !== "");
			await ensureDirsBelow(shareReal, parts);
			const expected = join(shareReal, ...parts);
			const real = await realpath(
				this.deps.storage.pathOf(target.share, target.subdir),
			);
			if (real !== expected) {
				throw forbidden("The Drop folder is not inside its share");
			}
			return {
				root: { path: real, encrypted: false, kind: "nas" },
				realRoot: real,
				staging,
			};
		}
		if (target.kind === "disk") {
			return { ...(await this.onDisk(target)), staging };
		}
		return { ...(await this.local()), staging };
	}

	/**
	 * Drop's folder on a data disk. Whatever is wrong there is UNAVAILABLE: the owner reads why, and a guest gets the answer of a link
	 * that does not exist, never one that comes from the disk.
	 */
	private async onDisk(
		target: DropDiskTarget,
	): Promise<Omit<ResolvedTarget, "staging">> {
		let name = "";
		try {
			if (!this.deps.disks)
				throw new NeoError("UNAVAILABLE", "Data disks are not available");
			const found = await this.deps.disks.ready(target);
			name = found.name;
			const real = await ownFolderOn(found.mount, found.folder);
			return {
				root: { path: real, encrypted: found.encrypted, kind: "disk" },
				realRoot: real,
				since: found.since,
			};
		} catch (error) {
			if (error instanceof NeoError && error.code === "UNAVAILABLE")
				throw error;
			this.deps.log?.("Drop's folder on its data disk cannot be used", {
				error,
			});
			throw new NeoError(
				"UNAVAILABLE",
				error instanceof DropError || error instanceof NeoError
					? error.message
					: name === ""
						? "Drop cannot get into its folder on its disk"
						: `Drop cannot get into its folder on the disk ${name}`,
			);
		}
	}

	/** Drop's own folder on the system disk. */
	async local(): Promise<Omit<ResolvedTarget, "staging">> {
		const path = this.deps.localRoot ?? DEFAULT_LOCAL_ROOT;
		await mkdir(path, { recursive: true, mode: 0o700 });
		const stateRoot = await realpath(
			this.deps.stateRoot ?? DEFAULT_STATE_ROOT,
		).catch(() => this.deps.stateRoot ?? DEFAULT_STATE_ROOT);
		const real = await realpath(path);
		return {
			root: {
				path,
				// The state lock encrypts /var/lib/neo: a Drop folder elsewhere is not on the encrypted volume. With preboot encryption the
				// folder is encrypted when it is on the root file system's device (not on another disk or a NAS).
				encrypted:
					(existsSync(this.deps.stateLockConf ?? STATE_LOCK_CONF) &&
						real.startsWith(stateRoot + sep)) ||
					(await this.onEncryptedRoot(real)),
				kind: "local",
			},
			realRoot: real,
		};
	}

	/** The local folder every upload is staged in (real path, 0700), whatever the Drop target is. */
	async stagingBase(): Promise<string> {
		const path =
			this.deps.stagingRoot ??
			`${this.deps.localRoot ?? DEFAULT_LOCAL_ROOT}-staging`;
		await mkdir(path, { recursive: true, mode: 0o700 });
		return realpath(path);
	}
}

/**
 * The real path of Drop's folder on a data disk. Every folder from the disk's top to it must be a real one: a disk may come from
 * another computer, with a link in its place that leads anywhere.
 */
async function ownFolderOn(mount: string, folder: string): Promise<string> {
	const top = await realpath(mount);
	let current = top;
	for (const part of relative(mount, folder).split(sep)) {
		current = join(current, part);
		if (part === ".." || !(await lstat(current)).isDirectory())
			throw forbidden("A link is in the way of the Drop folder on the disk");
	}
	if ((await realpath(current)) !== current)
		throw forbidden("The Drop folder is not on its disk");
	return current;
}

/**
 * Makes the folders `parts` below `base` one by one. A part that exists must be a real folder: a symlink (or a file) in the way
 * is refused. (Another machine could swap a folder for a link after this check; the file process looks at the folders again
 * before every operation, and under systemd it cannot see anything but the Drop root and staging whatever is swapped.)
 */
async function ensureDirsBelow(base: string, parts: string[]): Promise<void> {
	let current = base;
	for (const part of parts) {
		if (part === "") continue;
		current = join(current, part);
		let info = await lstat(current).catch(() => undefined);
		if (!info) {
			await mkdir(current, { mode: 0o700 }).catch((error: unknown) => {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			});
			info = await lstat(current);
		}
		if (!info.isDirectory()) throw forbidden("A symlink is in the way");
	}
}

// ---------------------------------------------------------------------------------------------------------------------------

/**
 * Dev and test mode: the same file server, in neo's own process, on a socket in a temporary folder. It follows the target
 * (`retarget`) instead of being restarted. It has no confinement; production uses `SystemdPlacement`.
 */
export class InProcessPlacement implements FilesPlacement {
	private started?: {
		server: FilesServer;
		client: FilesClient;
		dir: string;
	};
	private starting?: Promise<void>;

	constructor(private readonly resolver: TargetResolver) {}

	async ensure(): Promise<Placed> {
		const target = await this.resolver.resolve();
		const started = await this.start(target);
		started.server.retarget({
			root: target.realRoot,
			staging: target.staging,
		});
		return {
			client: started.client,
			root: target.root,
			staging: target.staging,
		};
	}

	private async start(target: ResolvedTarget) {
		if (!this.started) {
			this.starting ??= (async () => {
				const dir = await mkdtemp(join(tmpdir(), "neo-dfs-"));
				const socket = join(dir, "s");
				const server = new FilesServer({
					root: target.realRoot,
					staging: target.staging,
				});
				server.listenNow(socket);
				// The server never keeps neo (or a test run) alive on its own.
				server.unref();
				this.started = {
					server,
					client: new FilesClient({ socketPath: socket }),
					dir,
				};
			})();
			await this.starting;
		}
		return this.started as NonNullable<typeof this.started>;
	}

	/** Nothing is held between two calls. */
	async letGo(): Promise<void> {}

	async close(): Promise<void> {
		const started = this.started;
		this.started = undefined;
		this.starting = undefined;
		if (!started) return;
		await started.server.close();
		await rm(started.dir, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------------------------------------------------------

export interface SystemdPlacementDeps {
	resolver: TargetResolver;
	/** `/run/neo-drop`: the two links, the id folder and the socket folder are made here. */
	runDir?: string;
	/** Restarts `neo-drop-files.service` (the polkit-limited unit control). */
	restart: () => Promise<void>;
	/** How long to wait for the process to serve the new folders. Default 15 s. */
	waitMs?: number;
	/** Where `restart` is not asked again within this time. Default 3 s. */
	restartGapMs?: number;
	/** Where the data disks are. Default `/srv/disks`. */
	disksRoot?: string;
	clock?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

/** Where the process finds what neo gives it, below the run folder. */
export const runPaths = (runDir: string) => ({
	rootLink: join(runDir, "files-root"),
	stagingLink: join(runDir, "files-staging"),
	idDir: join(runDir, "files-id"),
	socketDir: join(runDir, "files"),
	socket: join(runDir, "files", "files.sock"),
});

/**
 * Production: the file process is the confined unit `neo-drop-files.service`. neo points it at the folders through two links in
 * its runtime folder that the unit binds (`/run/neo-drop/files-root` and `files-staging`), writes the `dev:ino` of each folder
 * into an id file that the process checks when it starts, and restarts the unit when the folders changed. Until the process
 * answers `/health` with the ids neo expects, every call is UNAVAILABLE ("storage starting").
 */
export class SystemdPlacement implements FilesPlacement {
	private readonly paths: ReturnType<typeof runPaths>;
	readonly client: FilesClient;
	private ready: string | undefined;
	/** The `since` of the data disk the process was pointed at last; undefined for any other folder. */
	private held: string | undefined;
	/** How often a disk was let go of: what was found out about it before that is old. */
	private lets = 0;
	private lastRestart = Number.NEGATIVE_INFINITY;
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly deps: SystemdPlacementDeps) {
		this.paths = runPaths(deps.runDir ?? DEFAULT_RUN_DIR);
		this.client = new FilesClient({
			socketPath: this.paths.socket,
			onDown: () => {
				this.ready = undefined;
			},
		});
	}

	async ensure(): Promise<Placed> {
		for (;;) {
			const lets = this.lets;
			const target = await this.deps.resolver.resolve();
			const placed = await this.place(target, () => this.lets === lets);
			if (placed) return placed;
		}
	}

	/** Null when a disk was let go of since `target` was looked up (`still`): it can be the one that left. */
	private async place(
		target: ResolvedTarget,
		still: () => boolean,
	): Promise<Placed | null> {
		const rootId = idOf(await lstat(target.realRoot));
		const stagingId = idOf(await lstat(target.staging));
		const key = [
			target.realRoot,
			rootId,
			target.staging,
			stagingId,
			target.since ?? "",
		].join("|");
		const placed: Placed = {
			client: this.client,
			root: target.root,
			staging: target.staging,
		};
		if (this.ready === key) return placed;
		// One provisioning at a time: a second caller waits for the first and then finds the key ready.
		const run = this.chain.then(async () => {
			if (!still()) return false;
			if (this.ready === key) return true;
			// The folder may look the same as before, and the process would still see the disk that went away.
			const again =
				this.held !== undefined &&
				target.since !== undefined &&
				this.held !== target.since;
			this.held = target.since;
			await this.provision(target, rootId, stagingId, again);
			this.ready = key;
			return true;
		});
		this.chain = run.catch(() => {});
		return (await run) ? placed : null;
	}

	/**
	 * A disk that left while the process has its folder open could not be connected again (nor closed, when it is encrypted). The
	 * process is pointed at the local folder instead; nothing is asked of it there, as every call goes through `ensure`.
	 */
	async letGo(): Promise<void> {
		this.lets += 1;
		const run = this.chain.then(async () => {
			if (this.held === undefined && !(await this.leftOnDisk())) return;
			this.ready = undefined;
			const { resolver } = this.deps;
			const target = {
				...(await resolver.local()),
				staging: await resolver.stagingBase(),
			};
			await this.provision(
				target,
				idOf(await lstat(target.realRoot)),
				idOf(await lstat(target.staging)),
				false,
			);
			this.held = undefined;
		});
		this.chain = run.catch(() => {});
		await run;
	}

	async close(): Promise<void> {}

	/**
	 * An earlier neod pointed the process at a data disk. It starts again together with neod, so it can have the disk open before this
	 * one has asked for anything.
	 */
	private async leftOnDisk(): Promise<boolean> {
		const at = await readlink(this.paths.rootLink).catch(() => "");
		return at.startsWith(`${this.deps.disksRoot ?? DATA_DISKS_ROOT}/`);
	}

	private async provision(
		target: ResolvedTarget,
		rootId: string,
		stagingId: string,
		/** What the process serves now does not count, whatever it says of itself. */
		again: boolean,
	): Promise<void> {
		const { rootLink, stagingLink, idDir, socketDir } = this.paths;
		await mkdir(socketDir, { recursive: true, mode: 0o700 });
		await mkdir(idDir, { recursive: true, mode: 0o700 });
		await replaceLink(target.realRoot, rootLink);
		await replaceLink(target.staging, stagingLink);
		await replaceFile(join(idDir, ROOT_ID_FILE), `${rootId}\n`);
		await replaceFile(join(idDir, STAGING_ID_FILE), `${stagingId}\n`);
		const sleep =
			this.deps.sleep ??
			((ms: number) => new Promise((r) => setTimeout(r, ms)));
		const now = this.deps.clock ?? Date.now;
		const deadline = now() + (this.deps.waitMs ?? 15_000);
		const serving = async () => {
			try {
				const health = await this.client.health();
				return health.root === rootId && health.staging === stagingId;
			} catch {
				return false;
			}
		};
		// A process that already serves exactly these folders (neo restarted, the target did not change) is left alone.
		if (!again && (await serving())) return;
		let restarted = false;
		for (;;) {
			if (now() - this.lastRestart >= (this.deps.restartGapMs ?? 3_000)) {
				this.lastRestart = now();
				try {
					await this.deps.restart();
					restarted = true;
				} catch (error) {
					if (error instanceof NeoError) throw error;
					throw new NeoError("UNAVAILABLE", "Drop storage is starting");
				}
			}
			await sleep(250);
			if ((restarted || !again) && (await serving())) return;
			if (now() >= deadline) {
				throw new NeoError("UNAVAILABLE", "Drop storage is starting");
			}
		}
	}
}

/** Points `link` at `target` in one step (a new link next to it, renamed over the old one). */
async function replaceLink(target: string, link: string): Promise<void> {
	const temporary = `${link}.${process.pid}.new`;
	await rm(temporary, { force: true });
	await symlink(target, temporary);
	await rename(temporary, link);
}

async function replaceFile(path: string, content: string): Promise<void> {
	const temporary = `${path}.${process.pid}.new`;
	await writeFile(temporary, content, { mode: 0o600 });
	await rename(temporary, path);
}
