import { constants } from "node:fs";
import { readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import {
	type HeldFile,
	mountPointOf,
	PROC_PATH_CHARS,
	type ProcFilesArgs,
	type ProcFilesResult,
	type ShareHolder,
} from "@neo/shared";
import { type MountInfoEntry, parseMountinfo } from "../mountinfo.js";
import { FIXED, LIMITS } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";
import {
	listPids,
	mapLimit,
	parseStat,
	readBounded,
	withoutDetail,
} from "./proc.js";
import { cleanText } from "./proc-redact.js";

/**
 * Who has which files and folders of a NAS share open: `proc.files` for the process overview, and the holders of a busy
 * share (mounts.ts). READ-ONLY and only the kernel's own tables: `ns/mnt`, one `mountinfo` per mount namespace, the `fd/*`
 * and `cwd` links, `fdinfo/<n>` of the links that point below a mount of a share, and `stat` of the holders. A link's text
 * is what the kernel keeps about the open file (`d_path`): nothing on the share is opened, listed, looked at or resolved, so
 * the NAS is not asked and a hung one cannot stop the scan.
 *
 * A link names the path inside the holding process's mount namespace, so a share is found by the device of its mount, not by
 * its path: a container that has `/mnt/neo/media` at `/media` is a holder like any program of the host. The mount of an open
 * file is the one its `fdinfo` names (`mnt_id`), so a file on another mount inside the share is not on the share.
 *
 * The mount points are read from the lowest process of a namespace. A process that changed its root is found like any other
 * (the kernel writes a link against the reader's root, so it is the whole path inside the namespace). Only when that lowest
 * process changed its root is the view narrow: then no link matches it, and nothing is guessed (the host's namespace is read
 * through PID 1).
 */

export interface ShareFilesDeps {
	/** `/proc`; tests use a folder of fixtures. */
	procRoot: string;
	/** `O_DIRECTORY` and `O_APPEND` of this machine (the first differs between arm64 and x86_64). */
	openFlags: { directory: number; append: number };
	now: () => number;
	monotonic: () => number;
	limits: {
		procMaxExamined: number;
		procConcurrency: number;
		procStatBytes: number;
		procDeadlineMs: number;
		procMountinfoBytes: number;
		shareFilesMaxFds: number;
		shareFilesMaxReadlinks: number;
		shareFilesMaxHeld: number;
		shareFilesMaxHolders: number;
		shareFilesMaxFiles: number;
		shareFilesMaxAnswerBytes: number;
	};
}

export const defaultShareFilesDeps = (): ShareFilesDeps => ({
	procRoot: FIXED.procRoot,
	openFlags: {
		directory: constants.O_DIRECTORY,
		append: constants.O_APPEND,
	},
	now: Date.now,
	monotonic: () => Number(process.hrtime.bigint() / 1_000_000n),
	limits: LIMITS,
});

const under = (path: string, point: string): boolean =>
	path.startsWith("/") &&
	(point === "/" || path === point || path.startsWith(`${point}/`));

/** The mount of `mounts` a path is on (the longest mount point; of two at one place the later), and the path below it. */
export function splitAtMount(
	link: string,
	mounts: readonly MountInfoEntry[],
): { mount: MountInfoEntry; below: string } | null {
	let found: MountInfoEntry | null = null;
	for (const mount of mounts)
		if (
			under(link, mount.mountPoint) &&
			(found === null || mount.mountPoint.length >= found.mountPoint.length)
		)
			found = mount;
	if (found === null) return null;
	const below =
		found.mountPoint === "/" ? link : link.slice(found.mountPoint.length);
	return { mount: found, below: below || "/" };
}

export interface FdInfo {
	pos: number | null;
	flags: number;
	mntId: number;
}

/** The position, the open flags (printed in octal) and the mount of one `fdinfo` text; null without the last two. */
export function parseFdinfo(text: string): FdInfo | null {
	const flags = /^flags:\s+([0-7]{1,12})$/m.exec(text)?.[1];
	const mount = /^mnt_id:\s+(\d{1,10})$/m.exec(text)?.[1];
	if (flags === undefined || mount === undefined) return null;
	const pos = Number(/^pos:\s+(\d{1,16})$/m.exec(text)?.[1] ?? Number.NaN);
	return {
		pos: Number.isSafeInteger(pos) ? pos : null,
		flags: Number.parseInt(flags, 8),
		mntId: Number(mount),
	};
}

/** A file deleted while open: the kernel says so, or NFS renamed it to `.nfsXXXX` on the server and the name is gone. */
export function isDeletedName(link: string): boolean {
	if (link.endsWith(" (deleted)")) return true;
	return /^\.nfs[0-9a-f]+$/.test(link.slice(link.lastIndexOf("/") + 1));
}

/** The NFS mount at `point`, never the automount under it. */
export function nfsMountAt(
	mounts: readonly MountInfoEntry[],
	point: string,
): MountInfoEntry | null {
	return (
		mounts.findLast(
			(m) => m.mountPoint === point && /^nfs4?$/.test(m.fstype),
		) ?? null
	);
}

/** A path as it leaves the helper: cleaned, and when too long the end is kept (the file's own name). */
function cleanPath(path: string): string {
	const flat = cleanText(path, Number.MAX_SAFE_INTEGER);
	if (flat.length <= PROC_PATH_CHARS) return flat;
	let tail = flat.slice(2 - PROC_PATH_CHARS);
	// never half of a surrogate pair
	const first = tail.charCodeAt(0);
	if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1);
	return `/…${tail}`;
}

/** A mount's source as it leaves the helper; null when it does not fit whole. */
function cleanSource(source: string): string | null {
	const flat = cleanText(source, Number.MAX_SAFE_INTEGER);
	return flat.length <= PROC_PATH_CHARS ? flat : null;
}

/** The device and the source of each named share, from the host's mount table; null for a share that is not mounted. */
export function shareDevices(
	hostMountinfo: string,
	names: readonly string[],
): ProcFilesResult["shares"] {
	const mounts = parseMountinfo(hostMountinfo);
	return names.map((name) => {
		const mount = nfsMountAt(mounts, mountPointOf(name));
		return {
			name,
			device: mount?.dev ?? null,
			source: mount ? cleanSource(mount.source) : null,
		};
	});
}

/** A mountinfo file, at most `max` bytes of whole lines; `cut` when there was more or nothing could be read. */
export async function readMountinfo(
	path: string,
	max: number,
): Promise<{ text: string; cut: boolean }> {
	const raw = await readBounded(path, max);
	if (raw === null) return { text: "", cut: true };
	const text = raw.toString("utf8");
	if (raw.length < max) return { text, cut: false };
	return { text: text.slice(0, text.lastIndexOf("\n") + 1), cut: true };
}

/** One open file or working folder on a mount of a share, in the kernel's own words. */
export interface Held {
	pid: number;
	/** Null for the working folder. */
	fd: number | null;
	link: string;
	mount: MountInfoEntry;
	/** Null for the working folder. */
	info: FdInfo | null;
	/** Of the process, read before anything of it was looked at; null when the caller did not ask (`readStart`). */
	startTime: number | null;
}

export interface Walk {
	procRoot: string;
	/** The devices of the shares looked for. */
	devices: ReadonlySet<string>;
	/** `<procRoot>/1/mountinfo`, already read by the caller. */
	hostMountinfo: string;
	/** True once the caller's time is up. */
	late: () => boolean;
	/** The start time of a process, for a caller that must tell it from a later one with the same number. */
	readStart?: (pid: number) => Promise<number | null>;
	/** Asked for each entry found; one it says no to is neither kept nor held against the cap. Default: all count. */
	wanted?: (found: Held) => boolean;
	limits: {
		procMaxExamined: number;
		procConcurrency: number;
		procMountinfoBytes: number;
		shareFilesMaxFds: number;
		shareFilesMaxReadlinks: number;
		shareFilesMaxHeld: number;
	};
}

/**
 * Every open file and working folder on a mount of one of the devices, over all processes and mount namespaces. Never
 * throws for a process that ended or cannot be read. `dropped` counts the entries over the cap, by `"<pid> <device>"`.
 */
export async function walkShareFiles(walk: Walk): Promise<{
	held: Held[];
	dropped: Map<string, number>;
	fdsRead: number;
	truncated: boolean;
}> {
	const { procRoot, devices, limits } = walk;
	const held: Held[] = [];
	const dropped = new Map<string, number>();
	let fdsRead = 0;
	let links = 0;
	let truncated = false;
	const stop = (): boolean => {
		if (!walk.late() && links < limits.shareFilesMaxReadlinks) return false;
		truncated = true;
		return true;
	};
	const link = (path: string) => readlink(path).catch(() => null);
	const keep = (found: Held): void => {
		if (walk.wanted && !walk.wanted(found)) return;
		if (held.length < limits.shareFilesMaxHeld) {
			held.push(found);
			return;
		}
		truncated = true;
		const key = `${found.pid} ${found.mount.dev}`;
		dropped.set(key, (dropped.get(key) ?? 0) + 1);
	};

	const listed = await listPids(procRoot).catch(() => [] as number[]);
	const pids = listed.slice(0, limits.procMaxExamined);
	if (listed.length > pids.length) truncated = true;

	const namespaces = await mapLimit(
		pids,
		limits.procConcurrency,
		async (pid) =>
			stop() ? null : link(join(procRoot, String(pid), "ns", "mnt")),
	);
	/** The processes of each mount namespace; the lowest number first, so its view (a namespace's init) is read. */
	const members = new Map<string, number[]>();
	for (const [i, ns] of namespaces.entries()) {
		if (ns === null) continue;
		const list = members.get(ns);
		if (list) list.push(pids[i] as number);
		else members.set(ns, [pids[i] as number]);
	}

	const mountsOf = async (
		ns: string,
		list: number[],
	): Promise<MountInfoEntry[]> => {
		for (const pid of list) {
			if (pid === 1) return parseMountinfo(walk.hostMountinfo);
			const dir = join(procRoot, String(pid));
			const read = await readMountinfo(
				join(dir, "mountinfo"),
				limits.procMountinfoBytes,
			);
			// The number may have been used again since its namespace was read: then this is another namespace's table.
			if (read.text === "" || (await link(join(dir, "ns", "mnt"))) !== ns)
				continue;
			if (read.cut) truncated = true;
			return parseMountinfo(read.text);
		}
		return [];
	};

	const scan = async (
		pid: number,
		mounts: MountInfoEntry[],
		shared: MountInfoEntry[],
	): Promise<void> => {
		const dir = join(procRoot, String(pid));
		if (stop()) return;
		let startTime: number | null = null;
		if (walk.readStart) {
			startTime = await walk.readStart(pid);
			if (startTime === null) return;
		}
		// The working folder has no fdinfo: the longest mount point it lies below decides, of every mount.
		links += 1;
		const cwd = await link(join(dir, "cwd"));
		const at = cwd === null ? null : splitAtMount(cwd, mounts);
		if (cwd !== null && at && devices.has(at.mount.dev))
			keep({
				pid,
				startTime,
				fd: null,
				link: cwd,
				mount: at.mount,
				info: null,
			});
		const all = (await readdir(join(dir, "fd")).catch(() => [] as string[]))
			.filter((name) => /^\d{1,10}$/.test(name))
			.map(Number)
			.sort((a, b) => a - b);
		if (all.length > limits.shareFilesMaxFds) truncated = true;
		for (const fd of all.slice(0, limits.shareFilesMaxFds)) {
			if (stop()) return;
			links += 1;
			fdsRead += 1;
			const target = await link(join(dir, "fd", String(fd)));
			if (target === null || !shared.some((m) => under(target, m.mountPoint)))
				continue;
			const raw = await readBounded(join(dir, "fdinfo", String(fd)), 4096);
			const info = raw === null ? null : parseFdinfo(raw.toString("utf8"));
			if (info === null) continue;
			// The file's own mount decides, not the text: a mount inside the share is not the share.
			const mount = shared.find((m) => m.id === info.mntId);
			if (mount && under(target, mount.mountPoint))
				keep({ pid, startTime, fd, link: target, mount, info });
		}
	};

	for (const [ns, list] of members) {
		if (stop()) break;
		const mounts = await mountsOf(ns, list);
		const shared = mounts.filter((m) => devices.has(m.dev));
		// Without a mount of a share nothing of these processes is looked at.
		if (shared.length === 0) continue;
		await mapLimit(list, limits.procConcurrency, (pid) =>
			scan(pid, mounts, shared),
		);
	}
	return { held, dropped, fdsRead, truncated };
}

const ACCESS = ["read", "write", "readwrite"] as const;
/** Regular files first, then folders, then the working folder. */
const RANK = { file: 0, folder: 1, cwd: 2 } as const;

function heldFile(
	{ fd, link, mount, info }: Held,
	openFlags: ShareFilesDeps["openFlags"],
): HeldFile {
	const deleted = isDeletedName(link);
	return {
		fd,
		mountPoint: cleanPath(mount.mountPoint),
		below: deleted ? "" : cleanPath(splitAtMount(link, [mount])?.below ?? "/"),
		kind:
			info === null
				? "cwd"
				: info.flags & openFlags.directory
					? "folder"
					: "file",
		access: info === null ? null : (ACCESS[info.flags & 3] ?? null),
		append: info !== null && (info.flags & openFlags.append) !== 0,
		pos: info?.pos ?? null,
		deleted,
		source: cleanSource(mount.source),
	};
}

export function createShareFilesModule(
	deps: ShareFilesDeps,
): OpsModule & { ops: Pick<Handlers, "proc.files"> } {
	async function look(args: ProcFilesArgs): Promise<ProcFilesResult> {
		const { limits } = deps;
		const started = deps.monotonic();
		const late = () => deps.monotonic() >= started + limits.procDeadlineMs;
		const host = await readMountinfo(
			join(deps.procRoot, "1", "mountinfo"),
			limits.procMountinfoBytes,
		);
		const shares = shareDevices(host.text, args.shares);
		const devices = new Set(shares.flatMap((s) => s.device ?? []));
		const startOf = async (pid: number): Promise<number | null> => {
			const stat = await readBounded(
				join(deps.procRoot, String(pid), "stat"),
				limits.procStatBytes,
			);
			return (stat && parseStat(stat.toString("utf8"), pid)?.startTime) ?? null;
		};
		// No share is mounted: nothing to look for, and no process is looked at.
		const walked =
			devices.size === 0
				? { held: [], dropped: new Map(), fdsRead: 0, truncated: false }
				: await walkShareFiles({
						procRoot: deps.procRoot,
						devices,
						hostMountinfo: host.text,
						late,
						readStart: startOf,
						limits,
					});
		let truncated = host.cut || walked.truncated;

		const groups = new Map<
			string,
			{ pid: number; device: string; held: Held[] }
		>();
		for (const held of walked.held) {
			const key = `${held.pid} ${held.mount.dev}`;
			const group = groups.get(key);
			if (group) group.held.push(held);
			else
				groups.set(key, {
					pid: held.pid,
					device: held.mount.dev,
					held: [held],
				});
		}
		const sorted = [...groups.values()].sort(
			(a, b) => a.pid - b.pid || a.device.localeCompare(b.device),
		);
		if (sorted.length > limits.shareFilesMaxHolders) truncated = true;

		let bytes = 0;
		const holders: ShareHolder[] = [];
		for (const group of sorted.slice(0, limits.shareFilesMaxHolders)) {
			// Read again: a process that ended during the look, or whose number another one has now, is left out.
			const startTime = await startOf(group.pid);
			if (startTime === null || startTime !== group.held[0]?.startTime)
				continue;
			const all = group.held
				.map((h) => heldFile(h, deps.openFlags))
				.sort(
					(a, b) => RANK[a.kind] - RANK[b.kind] || (a.fd ?? 0) - (b.fd ?? 0),
				);
			const files: HeldFile[] = [];
			for (const file of all.slice(0, limits.shareFilesMaxFiles)) {
				const size = Buffer.byteLength(JSON.stringify(file)) + 1;
				if (bytes + size > limits.shareFilesMaxAnswerBytes) {
					truncated = true;
					break;
				}
				bytes += size;
				files.push(file);
			}
			holders.push({
				pid: group.pid,
				startTime,
				device: group.device,
				files,
				more:
					all.length -
					files.length +
					(walked.dropped.get(`${group.pid} ${group.device}`) ?? 0),
			});
		}
		return {
			sampledAt: deps.now(),
			shares,
			holders,
			fdsRead: walked.fdsRead,
			truncated,
		};
	}

	return {
		ops: {
			"proc.files": (args) =>
				withoutDetail("The open files could not be read", () => look(args)),
		},
		unitNames: [],
	};
}
