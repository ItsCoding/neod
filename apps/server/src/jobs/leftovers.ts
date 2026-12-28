import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { VmDriver } from "@neo/host";
import { BoxId, isVmDiskPool } from "@neo/shared";
import { z } from "zod";

// What a job leaves on another box when its connection breaks (I-3). A job that makes things on box 2 writes each of them down in
// `leftovers.json` of its own folder BEFORE the call that makes it, and strikes it out when it has removed it again. The file is plain
// bookkeeping (no secret): when the job is over without having cleaned up (the box was away, or the process was killed), the server
// takes what is still in the file into its database and removes it from box 2 as soon as the box is online (`boxes/leftovers.ts`).

export const Leftover = z.strictObject({
	box: BoxId,
	/** A volume of a pool, or a machine the job defined (with the UUID it gave it, so that no other machine of that name is touched). */
	kind: z.enum(["volume", "machine"]),
	pool: z.string().max(100).default(""),
	name: z.string().min(1).max(250),
	uuid: z.string().max(64).optional(),
	/** What the thing looked like when the job left it (`machinePicture`, `volumePicture`): a thing that looks different now has been used since. */
	stamp: z.string().max(100).optional(),
});
export type Leftover = z.infer<typeof Leftover>;

const FILE = "leftovers.json";

/** The same thing: a volume by pool and name, a machine by name, each on one box. */
export function sameLeftover(
	a: Pick<Leftover, "box" | "kind" | "pool" | "name">,
	b: Pick<Leftover, "box" | "kind" | "pool" | "name">,
): boolean {
	return (
		a.box === b.box &&
		a.kind === b.kind &&
		(a.pool ?? "") === (b.pool ?? "") &&
		a.name === b.name
	);
}

/** What the file of a job folder says (nothing for a missing or unreadable file; an entry that does not fit the schema is left out). */
export function readLeftovers(dir: string): Leftover[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(dir, FILE), "utf8"));
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	return parsed.flatMap((item) => {
		const one = Leftover.safeParse(item);
		return one.success ? [one.data] : [];
	});
}

function save(dir: string, items: Leftover[]): void {
	if (items.length === 0) {
		rmSync(join(dir, FILE), { force: true });
		return;
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = join(dir, `${FILE}.tmp`);
	writeFileSync(tmp, JSON.stringify(items), { mode: 0o600 });
	chmodSync(tmp, 0o600);
	// one rename: a reader (or a crash) sees the old list or the new one, never half of it
	renameSync(tmp, join(dir, FILE));
}

/** Writes a thing down (again is fine). Call it before the call that makes the thing. */
export function noteLeftover(dir: string, item: Leftover): void {
	const items = readLeftovers(dir);
	if (items.some((i) => sameLeftover(i, item))) return;
	save(dir, [...items, Leftover.parse(item)]);
}

/** Records the stamp of a machine the job has written down (nothing when it is not on the list). */
export function stampLeftover(
	dir: string,
	item: Pick<Leftover, "box" | "kind" | "pool" | "name">,
	stamp: string,
): void {
	const items = readLeftovers(dir);
	const at = items.findIndex((i) => sameLeftover(i, item));
	const found = items[at];
	if (!found) return;
	items[at] = { ...found, stamp };
	save(dir, items);
}

/** Strikes a thing out: it was removed, or it was never the job's. */
export function clearLeftover(
	dir: string,
	item: Pick<Leftover, "box" | "kind" | "pool" | "name">,
): void {
	const items = readLeftovers(dir);
	const rest = items.filter((i) => !sameLeftover(i, item));
	if (rest.length !== items.length) save(dir, rest);
}

/** Removes the file (a job that succeeded has nothing left over). */
export function dropLeftovers(dir: string): void {
	rmSync(join(dir, FILE), { force: true });
	rmSync(join(dir, `${FILE}.tmp`), { force: true });
}

// What a thing looked like when the job left it, in numbers that only the box itself made: the volume's modification time, its size and
// the definition of the machine, as the box reported them. Two readings of the same file are equal as long as nobody writes to it, so
// the server compares what the box says now with what the box said then and never one box's clock with another's. A thing that was
// written (or changed) since is somebody's.

/**
 * How a volume looks to its box: its own time stamp and size, or null when the box does not say. Not the allocation: a file system
 * that settles its blocks later (XFS, btrfs) changes it without a write, which would keep a thing the job left.
 */
export function volumeSeen(v: {
	mtime: number | null;
	capacityBytes: number;
}): string | null {
	return v.mtime === null ? null : `${v.mtime}:${v.capacityBytes}`;
}

/** The picture of a volume on its box now (null when it is not there or the box gives no time for it). */
export async function volumePicture(
	vm: Pick<VmDriver, "volumes">,
	pool: string,
	name: string,
): Promise<string | null> {
	if (!isVmDiskPool(pool) && pool !== "neo-iso") return null;
	const found = (await vm.volumes(pool, { refresh: true })).find(
		(v) => v.name === name,
	);
	return found ? volumeSeen(found) : null;
}

/**
 * The picture of a machine on its box now: a hash of its definition and of the picture of each of its disks (null when a disk is not
 * there or has no time). It changes when the machine is redefined and when any disk is written, whatever the clocks say.
 */
export async function machinePicture(
	vm: Pick<VmDriver, "get" | "dumpXml" | "volumes">,
	name: string,
): Promise<string | null> {
	const detail = await vm.get(name);
	if (!detail) return null;
	const xml = await vm.dumpXml(name);
	const disks: string[] = [];
	for (const disk of detail.disks) {
		if (!disk.volume || !disk.pool) continue;
		const seen = await volumePicture(vm, disk.pool, disk.volume);
		if (seen === null) return null;
		disks.push(`${disk.pool}/${disk.volume}=${seen}`);
	}
	return createHash("sha256")
		.update(JSON.stringify([xml, disks.sort()]))
		.digest("hex");
}
