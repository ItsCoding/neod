import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BoxId } from "@neo/shared";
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
	/** What the machine looked like when the job made it (a hash of its definition): a machine that differs now has been changed since. */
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
