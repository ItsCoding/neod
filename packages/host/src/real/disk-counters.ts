import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	DISK_COUNTER_DISKS_MAX,
	DISK_COUNTER_GROUPS_MAX,
	DISK_COUNTER_IO_MAX,
	DISK_COUNTER_PATH_MAX,
	type DiskCounterDisk,
	type DiskCounterGroup,
	type DiskCounterIo,
	type DiskCounters,
} from "@neo/shared";
import { WHOLE_DISK } from "./proc.js";

// The read and write counters of this host's drives and cgroups since it started, for the counting of disk use (both boxes run
// this: this one through the activity driver, a box through the agent's `disk.counters`). No root, no program, only reads.
//
// The order matters: the cgroups below a parent first, then the parents, then /proc/diskstats. A parent is then never older than
// what is in it, and a drive never older than the cgroups. A read that fails for another reason than "it is gone" throws: a list
// with holes would make what was left out look new the next time, and be counted again.

const CGROUP = "sys/fs/cgroup";
/** The cgroups whose own children are read; anything else at the top is read as one. */
const PARENTS = ["system.slice", "machine.slice", "docker"];
const SECTOR = 512;
/** A cgroup that is removed while it is read answers one of these. */
const GONE = new Set(["ENOENT", "ENOTDIR", "ENODEV"]);

const gone = (error: unknown): null => {
	if (GONE.has((error as NodeJS.ErrnoException).code ?? "")) return null;
	throw error;
};
const text = (path: string): Promise<string | null> =>
	readFile(path, "utf8").catch(gone);
const list = (path: string) =>
	readdir(path, { withFileTypes: true }).catch(gone);

export interface BlockDevices {
	/** The physical drives: whole disks of `/sys/block`. */
	disks: DiskCounterDisk[];
	/** `major:minor` of every device whose `io.stat` lines count: the physical drives and the dm-crypt devices. */
	counted: Map<string, { name: string; layer: "disk" | "crypt" }>;
	/** There are more drives than are listed. */
	truncated: boolean;
}

const count = (value: string | undefined): number | null => {
	const n = Number(value);
	return value !== undefined && /^\d+$/.test(value) && Number.isSafeInteger(n)
		? n
		: null;
};

export async function readBlockDevices(root: string): Promise<BlockDevices> {
	const names = (await list(join(root, "sys/block"))) ?? [];
	const stats = await text(join(root, "proc/diskstats"));
	/** name -> `major:minor`, sectors read, sectors written */
	const lines = new Map<string, { dev: string; read: number; write: number }>();
	for (const line of (stats ?? "").split("\n")) {
		const f = line.trim().split(/\s+/);
		const [major, minor, name] = f;
		const read = count(f[5]);
		const write = count(f[9]);
		if (name && read !== null && write !== null)
			lines.set(name, { dev: `${major}:${minor}`, read, write });
	}
	const disks: DiskCounterDisk[] = [];
	const counted: BlockDevices["counted"] = new Map();
	let truncated = false;
	for (const name of names.map((e) => e.name).sort()) {
		const line = lines.get(name);
		if (!line) continue;
		const sys = join(root, "sys/block", name);
		if (name.startsWith("dm-")) {
			const uuid = await text(join(sys, "dm/uuid"));
			if (uuid?.startsWith("CRYPT-"))
				counted.set(line.dev, { name, layer: "crypt" });
			continue;
		}
		if (!WHOLE_DISK.test(name)) continue;
		const [seqText, sectors] = await Promise.all([
			text(join(sys, "diskseq")),
			text(join(sys, "size")),
		]);
		const seq = count(seqText?.trim());
		// a drive that is being pulled out as it is read
		if (seq === null) continue;
		if (disks.length >= DISK_COUNTER_DISKS_MAX) {
			truncated = true;
			continue;
		}
		counted.set(line.dev, { name, layer: "disk" });
		disks.push({
			name,
			seq,
			sizeBytes: (count(sectors?.trim()) ?? 0) * SECTOR,
			readBytes: line.read * SECTOR,
			writeBytes: line.write * SECTOR,
		});
	}
	return { disks, counted, truncated };
}

/** The lines of one `io.stat` that count. */
function ioLines(
	content: string,
	counted: BlockDevices["counted"],
): { io: DiskCounterIo[]; truncated: boolean } {
	const io: DiskCounterIo[] = [];
	for (const line of content.split("\n")) {
		const device = counted.get(line.slice(0, line.indexOf(" ")));
		if (!device) continue;
		const read = count(/\brbytes=(\d+)/.exec(line)?.[1]);
		const write = count(/\bwbytes=(\d+)/.exec(line)?.[1]);
		if (read === null || write === null) continue;
		if (io.length >= DISK_COUNTER_IO_MAX) return { io, truncated: true };
		io.push({
			dev: device.name,
			layer: device.layer,
			readBytes: read,
			writeBytes: write,
		});
	}
	return { io, truncated: false };
}

const usable = (path: string): boolean =>
	path.length <= DISK_COUNTER_PATH_MAX && /^[\x20-\x7e]+$/.test(path);

async function directories(dir: string): Promise<string[]> {
	return ((await list(dir)) ?? [])
		.filter((e) => e.isDirectory())
		.map((e) => e.name)
		.sort();
}

interface RawGroup {
	path: string;
	id: number;
	io: string | null;
}

async function rawGroup(root: string, path: string): Promise<RawGroup | null> {
	const dir = join(root, CGROUP, path);
	const found = await stat(dir).catch(gone);
	if (!found) return null;
	return { path, id: found.ino, io: await text(join(dir, "io.stat")) };
}

const rawGroups = async (
	root: string,
	paths: string[],
): Promise<RawGroup[]> => {
	const read = await Promise.all(paths.map((p) => rawGroup(root, p)));
	return read.filter((g): g is RawGroup => g !== null);
};

/** One look at this host: see `DiskCounters` in @neo/shared. */
export async function readDiskCounters(root = "/"): Promise<DiskCounters> {
	const top = (await directories(join(root, CGROUP))).filter(usable);
	const below: string[] = [];
	for (const parent of PARENTS) {
		if (!top.includes(parent)) continue;
		for (const name of await directories(join(root, CGROUP, parent)))
			below.push(`${parent}/${name}`);
	}
	// The top is always read; what does not fit is left out below it, and counts in the parent.
	const children = below.filter(usable);
	const room = Math.max(0, DISK_COUNTER_GROUPS_MAX - top.length);
	let truncated =
		children.length > room || top.length > DISK_COUNTER_GROUPS_MAX;
	const inner = await rawGroups(root, children.slice(0, room));
	const outer = await rawGroups(root, top.slice(0, DISK_COUNTER_GROUPS_MAX));
	const [devices, uptime, boot] = await Promise.all([
		readBlockDevices(root),
		readFile(join(root, "proc/uptime"), "utf8"),
		readFile(join(root, "proc/sys/kernel/random/boot_id"), "utf8"),
	]);
	const groups: DiskCounterGroup[] = [...inner, ...outer].map((g) => {
		if (g.io === null) return { path: g.path, id: g.id, io: null };
		const lines = ioLines(g.io, devices.counted);
		truncated ||= lines.truncated;
		return { path: g.path, id: g.id, io: lines.io };
	});
	return {
		bootId: boot.trim(),
		uptimeMs: Math.round(Number(uptime.split(" ")[0]) * 1000),
		disks: devices.disks,
		groups,
		truncated: truncated || devices.truncated,
	};
}

/** Which `io.stat` lines add up to what reached the drives; see `parseIoStat`. */
export interface IoDevices {
	read: ReadonlySet<string>;
	write: ReadonlySet<string>;
}

/** What `ioDevices` found last, by root. */
const lastDevices = new Map<string, IoDevices>();

/**
 * Reads are counted on the drives only, writes on the drives and on dm-crypt devices: an encrypted write reaches the drive by a
 * kernel thread, so the cgroup has it on the dm-crypt device and nowhere else (a read keeps its cgroup down to the drive). Lines
 * of LVM and other layers are never counted. A round in which no drive is found goes by the last set: counting every line for
 * one round would show the difference as traffic. Undefined while no drive was ever found (then every line counts).
 */
export async function ioDevices(root: string): Promise<IoDevices | undefined> {
	const devices = await readBlockDevices(root).catch(() => null);
	if (!devices || devices.disks.length === 0) return lastDevices.get(root);
	const read = new Set<string>();
	const write = new Set<string>();
	for (const [dev, { layer }] of devices.counted) {
		if (layer === "disk") read.add(dev);
		write.add(dev);
	}
	lastDevices.set(root, { read, write });
	return { read, write };
}
