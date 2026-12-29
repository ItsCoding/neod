import { existsSync, rmSync } from "node:fs";
import { DATA_SLOTS, type DataSlot } from "@neo/shared";
import Database from "better-sqlite3";
import { eq, isNotNull, ne, or } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { dataDisk, stack, stackData } from "../../db/schema.js";
import { UNSEEN_MACHINES } from "../../machines/places.js";

// Before neod goes back to an older release together with the database from before the update: what lies on a data disk now, or in a volume
// neod made for a move, and is not in that database. A move back to the system disk makes a new volume too, so it does not undo a move here. The older neod would start such an app on its old data (or on none), would not back up such a machine, and would not
// know where Docker's images are.

export interface GoingBackDeps {
	db: Db;
	/** The machines with a disk at that place, also those that are off. */
	machinesOn: (slot: DataSlot) => Promise<string[]>;
	/** Where Docker's images are. */
	dockerPlace: () => Promise<string>;
	/** The apps and machines whose data is being moved, or whose cut move is not settled. */
	moving: () => string[];
}

/** One piece of an app's data, as both databases say it. The volume counts: a second move to the same disk makes another one. */
const pieceKey = (r: {
	stackId: string;
	item: string;
	place: string;
	volume: string | null;
}) => JSON.stringify([r.stackId, r.item, r.place, r.volume]);

/** What a copy of the database knows: the disks by their own id, and the pieces of apps on them. A table it lacks knows nothing. */
function knownIn(path: string | null): {
	disks: Set<string>;
	pieces: Set<string>;
} {
	const none = { disks: new Set<string>(), pieces: new Set<string>() };
	if (path === null) return none;
	let copy: Database.Database | undefined;
	const made = [`${path}-shm`, `${path}-wal`].filter((f) => !existsSync(f));
	try {
		copy = new Database(path, { readonly: true, fileMustExist: true });
		const has = (table: string) =>
			copy
				?.prepare(
					"select 1 from sqlite_master where type = 'table' and name = ?",
				)
				.get(table) !== undefined;
		if (has("data_disk"))
			for (const r of copy
				.prepare("select slot, disk_id as diskId from data_disk")
				.all() as { slot: string; diskId: string }[])
				none.disks.add(`${r.slot} ${r.diskId}`);
		if (has("stack_data"))
			for (const r of copy
				.prepare(
					"select stack_id as stackId, item, place, volume from stack_data",
				)
				.all() as Parameters<typeof pieceKey>[0][])
				none.pieces.add(pieceKey(r));
		return none;
	} catch {
		// not a database neod can read: it knows nothing for certain
		return { disks: new Set(), pieces: new Set() };
	} finally {
		copy?.close();
		// SQLite leaves these beside a copy it has only read; nothing was ever written to them
		for (const beside of made) rmSync(beside, { force: true });
	}
}

const list = (names: string[]): string =>
	names.length < 2
		? names.join("")
		: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Why neod does not go back with this copy of the database now, naming what is to be moved first; null when nothing is left behind. */
export async function leftBehind(
	deps: GoingBackDeps,
	dbCopy: string | null,
): Promise<string | null> {
	const { db } = deps;
	const pieces = db
		.select({
			stackId: stackData.stackId,
			item: stackData.item,
			place: stackData.place,
			volume: stackData.volume,
			name: stack.name,
		})
		.from(stackData)
		.innerJoin(stack, eq(stack.id, stackData.stackId))
		// on the system disk without a volume of its own: where the compose file has it, as every neod knows it
		.where(or(ne(stackData.place, "system"), isNotNull(stackData.volume)))
		.all();
	const disks = new Map(
		db
			.select()
			.from(dataDisk)
			.all()
			.map((d) => [d.slot as string, d.diskId]),
	);
	const moving = [...new Set(deps.moving())];
	if (pieces.length === 0 && disks.size === 0 && moving.length === 0)
		return null;
	if (moving.length > 0)
		return `neod still moves the data of ${list(moving)}. Wait until that is done, then go back`;
	const known = knownIn(dbCopy);
	const knowsDisk = (slot: string) =>
		disks.has(slot) && known.disks.has(`${slot} ${disks.get(slot)}`);

	const apps = [
		...new Set(
			pieces
				.filter(
					(p) =>
						!known.pieces.has(pieceKey(p)) ||
						(p.place !== "system" && !knowsDisk(p.place)),
				)
				.map((p) => p.name)
				.sort(),
		),
	];
	const slots = DATA_SLOTS.filter((s) => disks.has(s) && !knowsDisk(s));
	const found = (
		await Promise.all(slots.map((slot) => deps.machinesOn(slot)))
	).flat();
	if (found.includes(UNSEEN_MACHINES))
		return "neod cannot see now which machines have a disk on a data disk, and the older neod would not know them. Try again when the machines answer";
	const machines = [...new Set(found)].sort();
	const docker = slots.length > 0 ? await deps.dockerPlace() : "system";
	const what = [
		...(machines.length > 0
			? [
					`the disks of the ${machines.length === 1 ? "machine" : "machines"} ${list(machines)}`,
				]
			: []),
		...(docker !== "system" && !knowsDisk(docker) ? ["Docker's images"] : []),
	];
	const one = apps.length === 1;
	const said = [
		// moving it back is no way out: on the system disk it gets a new volume as well
		...(apps.length > 0
			? [
					`The data of ${list(apps)} was moved and lies in new volumes now, also when it is on the system disk again. The older neod does not know them and would start ${one ? "this app" : "these apps"} on old data or on none. Stay on this version while you have ${one ? "it" : "them"}`,
				]
			: []),
		...(what.length > 0
			? [
					`The older neod does not know what lies on your data disks. Move this back to the system disk first: ${what.join("; ")}`,
				]
			: []),
	];
	return said.length > 0 ? said.join(". ") : null;
}
