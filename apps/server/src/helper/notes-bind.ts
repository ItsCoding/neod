import { constants } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	open,
	readFile,
	stat,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	type MountName,
	mountUnitOf,
	NeoError,
	NOTES_NAS_FOLDER,
	NOTES_NAS_PATH,
	NOTES_NAS_UNIT,
} from "@neo/shared";
import { findMount, isShareFolder } from "../mountinfo.js";
import { idOf } from "./firmware.js";
import { FIXED, LIMITS, type RunChild, unitDirs } from "./limits.js";
import { MOUNT_UNIT_NAMES, parseMountUnit } from "./mounts.js";
import type { Handlers, OpsModule } from "./ops.js";
import { createUnitStore, UNIT_MARKER, type UnitStore } from "./units.js";

// The Notes folder of a NAS share as one bind mount (docs/superpowers/specs/notes-fix-as-built.md). neo.service has no
// write access to /mnt/neo in its ReadWritePaths; this module bind-mounts `<share>/neo-notes` onto the fixed path
// `/var/lib/neonotesnas` (NOTES_NAS_PATH), which the Notes app uses as its root while a share is chosen. (That keeps /mnt/neo
// out of neo's ReadWritePaths; it is not a barrier against a neo that is compromised, see the as-built note.) Like the NFS
// mounts, the mounting is done by systemd from a unit this module writes (`var-lib-neonotesnas.mount`); the helper never runs
// `mount`. No path comes from the caller: the share is a validated `MountName` of a share whose mount unit the helper itself
// wrote, the target and the folder name are constants.
//
// The unit has no [Install] section: it is started by this module after its checks and never enabled, so nothing mounts a
// folder of the share at boot without them (neo asks again when it starts and whenever the share turns mounted).
//
// The mount point is the part that must not be neo's: a root mount onto a folder that neo can rename or swap for a link is a
// root-level write wherever the link points. So the mount point is a root-owned folder outside neo's tree (made by the
// installer; the helper only checks it, it never creates it). The order of a start is: take down what is mounted there that is
// not the intended bind, require nothing else to be mounted there, look at the (now bare) mount point through a handle
// (O_NOFOLLOW + O_DIRECTORY, then fstat: a real directory, owned by root, not writable by others, in a parent like that),
// make and hold the folder in the share through handles, start the unit, and read the result back (the helper's own
// /proc/self/mountinfo, and the device and inode of the mount against the folder that was held).
//
// Residual: the unit's `What=` is a path that mount(8) resolves (and follows links in) when the unit starts, after the
// checks. A link planted at `<share>/neo-notes` in that window is caught by the read-back, but the wrong bind is mounted for a
// moment, and a neo that keeps a file open on it can keep it busy so that it cannot be unmounted (that is logged and the
// request fails). It gives no root: the target is root's, the mount is nosuid,nodev,noexec, and it reaches only what neo's
// own user may access.

/** The only unit this module writes. */
export const NOTES_BIND_UNIT_NAMES: RegExp[] = [/^var-lib-neonotesnas\.mount$/];

/** The text of a bind unit. `BindsTo` + `After` unmount the bind before the share is unmounted. No [Install]. */
export function renderShareBindUnit(unit: {
	share: MountName;
	/** The folder inside the share: plain names joined by `/`. */
	folder: string;
	where: string;
	comment: string;
	description: string;
}): string {
	const shareMount = mountUnitOf(unit.share);
	return `${[
		UNIT_MARKER,
		`# ${unit.comment}`,
		"# Started by neo-helper after its checks, never enabled: it has no install section on purpose.",
		"[Unit]",
		`Description=${unit.description}`,
		`BindsTo=${shareMount}`,
		`After=${shareMount}`,
		"",
		"[Mount]",
		`What=/mnt/neo/${unit.share}/${unit.folder}`,
		`Where=${unit.where}`,
		"Type=none",
		"Options=bind,nosuid,nodev,noexec",
		"TimeoutSec=45",
	].join("\n")}\n`;
}

/** The text of the Notes bind unit for a share. */
export const renderNotesBindUnit = (share: MountName): string =>
	renderShareBindUnit({
		share,
		folder: NOTES_NAS_FOLDER,
		where: NOTES_NAS_PATH,
		comment: `Notes folder of the NAS share "${share}" (managed by neo, choose the share in the Notes app)`,
		description: `neo Notes folder on NAS share ${share}`,
	});

/** What one bind of a folder of a share is. The Notes folder here, Memory's in memory-bind.ts. */
export interface ShareBind {
	/** The operations are `<op>.bind.start` and `<op>.bind.stop`. */
	op: string;
	/** As the messages say it: "the <name> folder". */
	name: string;
	/** The one unit, and the names the module may write. */
	unit: string;
	unitNames: RegExp[];
	mountPoint: string;
}

/** Device and inode of a directory. */
export interface DirIdentity {
	dev: bigint;
	ino: bigint;
}

export interface ShareBindDeps {
	unitDir: string;
	/** With the state lock: the folder of the encrypted volume the units are kept in (`unitDir` is then tmpfs). */
	persistDir?: string;
	mountRoot: string;
	run?: RunChild;
	systemctl?: string;
	/** The user that should own the folder in the share; a failure to give it away is ignored (a NAS that maps all users). */
	passwd?: string;
	group?: string;
	owner?: string;
	/** Gives the folder (by its handle, never by a path) to a user. */
	chown?: (folder: FileHandle, uid: number, gid: number) => Promise<void>;
	/** Where the mount goes; tests use a temporary folder. */
	mountPoint?: string;
	/** The uid the mount point and its parent must belong to (0). */
	ownerUid?: number;
	/** The helper's own `/proc/self/mountinfo`. */
	mountinfo?: () => Promise<string>;
	/** Device and inode of the mount point as it is now (after the mount: the folder in the share). Tests replace it. */
	statMount?: (path: string) => Promise<DirIdentity>;
	/** One line to the journal (stderr of the helper). */
	log?: (line: string) => void;
	now?: () => number;
	/** How long a call on the mount point or the folder in the share may take (a hung server blocks the calls on it for good). */
	folderDeadlineMs?: number;
	minGapMs?: number;
	maxPerMinute?: number;
}

export type NotesBindDeps = ShareBindDeps;

export const defaultNotesBindDeps = (): NotesBindDeps => ({
	...unitDirs(),
	mountRoot: FIXED.mountRoot,
});

export type NotesBindOp = "notes.bind.start" | "notes.bind.stop";

const O_DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

const errnoOf = (error: unknown): string | undefined =>
	(error as NodeJS.ErrnoException | undefined)?.code;

/** Opens a folder without following a link at its last name; null when there is nothing; CONFLICT for a link or a file. */
async function openFolder(
	path: string,
	what: string,
): Promise<FileHandle | null> {
	try {
		return await open(path, O_DIR);
	} catch (error) {
		const code = errnoOf(error);
		if (code === "ENOENT") return null;
		if (code === "ELOOP" || code === "ENOTDIR")
			throw new NeoError("CONFLICT", `${what} is not a folder`);
		throw new NeoError("UNAVAILABLE", `${what} cannot be read`);
	}
}

export function createNotesBindModule(
	deps: NotesBindDeps,
): OpsModule & { ops: Pick<Handlers, NotesBindOp> } {
	const bind = createShareBind(
		{
			op: "notes",
			name: "Notes",
			unit: NOTES_NAS_UNIT,
			unitNames: NOTES_BIND_UNIT_NAMES,
			mountPoint: deps.mountPoint ?? NOTES_NAS_PATH,
		},
		deps,
	);
	return {
		unitNames: NOTES_BIND_UNIT_NAMES,
		ops: {
			"notes.bind.start": ({ share }) =>
				bind.start(share, [NOTES_NAS_FOLDER], renderNotesBindUnit(share)),
			"notes.bind.stop": () => bind.stop(),
		},
	};
}

/**
 * The mount and unmount of one bind, with all the checks described above. `folder` is the folder inside the share, one plain
 * name per level: only the last is closed to others (0700); a level above holds other things too.
 */
export function createShareBind(spec: ShareBind, deps: ShareBindDeps) {
	const { mountPoint, unit } = spec;
	const ownerUid = deps.ownerUid ?? 0;
	const now = deps.now ?? (() => Date.now());
	const deadlineMs = deps.folderDeadlineMs ?? 15_000;
	const minGapMs = deps.minGapMs ?? LIMITS.notesBindMinGapMs;
	const maxPerMinute = deps.maxPerMinute ?? LIMITS.notesBindMaxPerMinute;
	const readMountinfo =
		deps.mountinfo ?? (() => readFile("/proc/self/mountinfo", "utf8"));
	const statMount =
		deps.statMount ??
		(async (path: string): Promise<DirIdentity> => {
			const info = await stat(path, { bigint: true });
			return { dev: info.dev, ino: info.ino };
		});
	const log = deps.log ?? ((line: string) => console.error(line));
	const own: UnitStore = createUnitStore({
		dir: deps.unitDir,
		persistDir: deps.persistDir,
		allow: spec.unitNames,
		run: deps.run,
		systemctl: deps.systemctl,
	});
	// Read and start of the share's own mount unit only; this store never writes one.
	const shares: UnitStore = createUnitStore({
		dir: deps.unitDir,
		persistDir: deps.persistDir,
		allow: MOUNT_UNIT_NAMES,
		run: deps.run,
		systemctl: deps.systemctl,
	});
	const chown =
		deps.chown ??
		(async (folder: FileHandle, uid: number, gid: number) =>
			folder.chown(uid, gid));

	// ---- rate limit: a request that would change something ----
	let last = Number.NEGATIVE_INFINITY;
	let recent: number[] = [];
	function takeSlot(): void {
		const t = now();
		recent = recent.filter((at) => t - at < 60_000);
		if (t - last < minGapMs || recent.length >= maxPerMinute)
			throw new NeoError(
				"UNAVAILABLE",
				`The ${spec.name} folder was changed a moment ago; try again in a few seconds`,
			);
		last = t;
		recent.push(t);
	}

	/**
	 * A call on the mount point or on the share, under a deadline and never twice at once: a call on a hung NFS path does not
	 * come back, and every flap of a stalled share would leave one more blocked thread in the helper (the same rule as the
	 * stuck-probe set of mount.status).
	 */
	let busy = false;
	async function bounded<T>(fn: () => Promise<T>): Promise<T> {
		const unanswered = new NeoError(
			"UNAVAILABLE",
			`The share is not answering, so the ${spec.name} folder cannot be used`,
		);
		if (busy) throw unanswered;
		busy = true;
		const pending = fn();
		const release = () => {
			busy = false;
		};
		pending.then(release, release);
		let timer: NodeJS.Timeout | undefined;
		try {
			return await Promise.race([
				pending,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => reject(unanswered), deadlineMs);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * The mount point is a real folder, owned by root and not writable by others, in a parent like that. Looked at through a
	 * handle opened with O_NOFOLLOW, and the handle must be the same inode `lstat` saw. The helper writes nothing there. It
	 * is only called while nothing is mounted at the point: with a mount on it these calls would describe the mounted folder.
	 */
	async function checkMountPoint(): Promise<void> {
		const bad = (why: string) =>
			new NeoError(
				"CONFLICT",
				`The ${spec.name} mount point is not safe: ${why}`,
			);
		const owned = (mode: number, uid: number) =>
			uid === ownerUid && (mode & 0o022) === 0;
		const parent = await lstat(dirname(mountPoint)).catch(() => null);
		if (
			parent === null ||
			parent.isSymbolicLink() ||
			!parent.isDirectory() ||
			!owned(parent.mode, parent.uid)
		)
			throw bad("its parent folder");
		const info = await lstat(mountPoint).catch((error: unknown) => {
			if (errnoOf(error) === "ENOENT")
				throw new NeoError(
					"UNAVAILABLE",
					`The ${spec.name} mount point does not exist (the installer makes it)`,
				);
			throw new NeoError(
				"UNAVAILABLE",
				`The ${spec.name} mount point cannot be read`,
			);
		});
		if (info.isSymbolicLink() || !info.isDirectory()) throw bad("not a folder");
		let handle: FileHandle | null;
		try {
			handle = await open(mountPoint, O_DIR);
		} catch (error) {
			if (errnoOf(error) === "ELOOP" || errnoOf(error) === "ENOTDIR")
				throw bad("not a folder");
			throw new NeoError(
				"UNAVAILABLE",
				`The ${spec.name} mount point cannot be read`,
			);
		}
		try {
			const through = await handle.stat();
			if (through.dev !== info.dev || through.ino !== info.ino)
				throw bad("it changed while it was checked");
			if (!owned(through.mode, through.uid))
				throw bad("it is not owned by root or others can write to it");
		} finally {
			await handle.close().catch(() => {});
		}
	}

	/**
	 * `<mountRoot>/<share>/<folder>` as real folders: made when missing, never a link or a file. Opened through handles (the
	 * share's folder, then each child by `/proc/self/fd/N`) so a swap after the check changes nothing; mode and owner are set
	 * on the handle, and only on a folder made here. The share must be a mounted NFS share, or a folder would be made on the
	 * local disk. Returns the device and inode of the last folder, to compare with the mount that comes out of the unit.
	 */
	async function ensureFolder(
		share: MountName,
		folder: readonly string[],
	): Promise<DirIdentity> {
		const base = join(deps.mountRoot, share);
		const mounted = findMount(await readMountinfo(), base);
		if (mounted === null || !mounted.fstype.startsWith("nfs"))
			throw new NeoError(
				"UNAVAILABLE",
				`The share is not mounted, so the ${spec.name} folder cannot be used`,
			);
		const shareDir = await openFolder(base, "The share");
		if (shareDir === null)
			throw new NeoError("UNAVAILABLE", "The share cannot be read");
		let parent = shareDir;
		let path = base;
		try {
			for (const [level, name] of folder.entries()) {
				path = join(path, name);
				const last = level === folder.length - 1;
				const opened = await makeFolder(parent, path, name, last);
				await parent.close().catch(() => {});
				parent = opened;
			}
			const info = await parent.stat({ bigint: true });
			return { dev: info.dev, ino: info.ino };
		} finally {
			await parent.close().catch(() => {});
		}
	}

	async function makeFolder(
		parent: FileHandle,
		path: string,
		name: string,
		last: boolean,
	): Promise<FileHandle> {
		// The name below the open handle. Linux only (the helper runs nowhere else); the plain path keeps tests running elsewhere.
		const child =
			process.platform === "linux"
				? `/proc/self/fd/${parent.fd}/${name}`
				: path;
		let folder = await openFolder(child, name);
		if (folder !== null) return folder;
		let created = false;
		try {
			await mkdir(child, { mode: 0o700 });
			created = true;
		} catch (error) {
			// somebody else made it a moment ago: opened and judged below like any existing one
			if (errnoOf(error) !== "EEXIST")
				throw new NeoError(
					"UNAVAILABLE",
					`The ${spec.name} folder could not be made`,
				);
		}
		folder = await openFolder(child, name);
		if (folder === null)
			throw new NeoError(
				"UNAVAILABLE",
				`The ${spec.name} folder cannot be read`,
			);
		if (!created) return folder;
		await folder.chmod(last ? 0o700 : 0o755).catch(() => {});
		// "neo" can write there when the NAS keeps owners; a NAS that maps every user to one account refuses the chown.
		const passwd = await readFile(deps.passwd ?? FIXED.passwd, "utf8").catch(
			() => "",
		);
		const uid = idOf(passwd, deps.owner ?? "neo");
		if (uid !== null) {
			const group = await readFile(deps.group ?? FIXED.group, "utf8").catch(
				() => "",
			);
			const gid = idOf(group, deps.owner ?? "neo") ?? uid;
			await chown(folder, uid, gid).catch(() => {});
		}
		return folder;
	}

	/** The share's `server:/export`, from the unit the helper wrote; NOT_FOUND when the share is not set up. */
	async function sourceOf(share: MountName): Promise<string> {
		const text = await shares.readOwnedUnit(mountUnitOf(share));
		const spec = text === null ? null : parseMountUnit(share, text);
		if (spec === null)
			throw new NeoError("NOT_FOUND", "That share is not set up");
		return `${spec.server}:${spec.export}`;
	}

	const ok = { ok: true } as const;

	async function mountedNow() {
		return findMount(await readMountinfo(), mountPoint);
	}

	/** Stops and removes our unit. A failure to stop it is CONFLICT and goes to the journal with the reason. */
	async function stopBind(why: string): Promise<void> {
		const text = await own.readOwnedUnit(unit);
		if (text === null) return;
		try {
			await own.stop([unit]);
		} catch (error) {
			log(
				`${spec.op}.bind: ${unit} could not be stopped (${why}): ${error instanceof Error ? error.message : String(error)}`,
			);
			throw new NeoError(
				"CONFLICT",
				`The ${spec.name} folder is busy or could not be unmounted`,
			);
		}
		// not enabled any more (no [Install]); an older unit may still be, so this also removes its link
		await own.disableNow(unit).catch(() => {});
		await own.removeOwnedUnit(unit);
		// the stop said yes: the point must really be empty now
		if ((await mountedNow()) !== null) {
			log(
				`${spec.op}.bind: something is still mounted at ${mountPoint} after ${unit} was stopped (${why})`,
			);
			throw new NeoError(
				"CONFLICT",
				`The ${spec.name} folder is busy or could not be unmounted`,
			);
		}
	}

	return {
		/** Mounts `<share>/<folder>` with the unit text `wanted`, replacing what was bound before. */
		async start(
			share: MountName,
			folder: readonly string[],
			wanted: string,
		): Promise<typeof ok> {
			const inShare = folder.join("/");
			const source = await sourceOf(share);
			const current = await own.readOwnedUnit(unit);
			// Already as asked (the unit is this one and the mount is this share's folder): nothing to do, no slot used.
			if (
				current === wanted &&
				isShareFolder(await mountedNow(), source, inShare)
			)
				return ok;
			takeSlot();
			// First of all, what is mounted there and is not the intended bind goes (another share's, a wrong source, an
			// older unit): none of the checks below may look at, or write through, a wrong mount.
			if (
				current !== null &&
				(current !== wanted || (await mountedNow()) !== null)
			)
				await stopBind(`replacing the ${spec.name} bind`);
			if ((await mountedNow()) !== null)
				throw new NeoError(
					"CONFLICT",
					`Something else is mounted at the ${spec.name} mount point`,
				);
			// The mount point is bare now: it is looked at.
			await bounded(checkMountPoint);
			// The share is mounted next (systemd waits for the server up to 30 s); only then is the folder made inside it.
			try {
				await shares.start(mountUnitOf(share));
			} catch (error) {
				if (error instanceof NeoError && error.code === "UNAVAILABLE")
					throw new NeoError(
						"UNAVAILABLE",
						`The share did not mount, so the ${spec.name} folder cannot be used`,
					);
				throw error;
			}
			const held = await bounded(() => ensureFolder(share, folder));
			await own.writeOwnedUnit(unit, wanted);
			try {
				await own.start(unit);
			} catch (error) {
				// A mount job can report failure after mount(2) worked: whatever is there is not trusted, it is taken down.
				log(
					`${spec.op}.bind: ${unit} did not start: ${error instanceof Error ? error.message : String(error)}`,
				);
				await stopBind("start failed");
				throw new NeoError(
					"UNAVAILABLE",
					`The ${spec.name} folder could not be mounted`,
				);
			}
			// Read back from the helper's own view: the mount that is there must be this share's Notes folder, and the very
			// directory that was held, not only a path with the right name.
			let intended = isShareFolder(await mountedNow(), source, inShare);
			if (intended) {
				try {
					const at = await bounded(() => statMount(mountPoint));
					intended = at.dev === held.dev && at.ino === held.ino;
				} catch {
					intended = false;
				}
			}
			if (!intended) {
				log(
					`${spec.op}.bind: the mount at ${mountPoint} is not the ${spec.name} folder of share ${share}; taking it down`,
				);
				try {
					await stopBind("read-back failed");
				} catch {
					throw new NeoError(
						"CONFLICT",
						`The ${spec.name} folder was not mounted as intended and could not be unmounted`,
					);
				}
				throw new NeoError(
					"UNAVAILABLE",
					`The ${spec.name} folder was not mounted as intended`,
				);
			}
			return ok;
		},

		async stop(): Promise<typeof ok> {
			if ((await own.readOwnedUnit(unit)) === null) return ok;
			takeSlot();
			await stopBind("stop requested");
			if ((await mountedNow()) !== null)
				throw new NeoError(
					"CONFLICT",
					`The ${spec.name} folder is busy or could not be unmounted`,
				);
			return ok;
		},
	};
}
