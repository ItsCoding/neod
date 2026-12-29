import { existsSync, rmSync } from "node:fs";
import { DATA_SLOTS, type DataSlot } from "@neo/shared";
import Database from "better-sqlite3";
import { eq, ne } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { dataDisk, stack, stackData } from "../../db/schema.js";
import { UNSEEN_MACHINES } from "../../machines/places.js";

// Before neod goes back to an older release together with the database from before the update: what lies on a data disk now, and is not
// in that database. The older neod would start such an app on its old data (or on none), would not back up such a machine, and would not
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

/** One piece of an app's data on a disk, as both databases say it. */
const pieceKey = (r: { stackId: string; item: string; place: string }) =>
	JSON.stringify([r.stackId, r.item, r.place]);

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
				.prepare("select stack_id as stackId, item, place from stack_data")
				.all() as { stackId: string; item: string; place: string }[])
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
			name: stack.name,
		})
		.from(stackData)
		.innerJoin(stack, eq(stack.id, stackData.stackId))
		.where(ne(stackData.place, "system"))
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

	const appsOf = (there: boolean) => [
		...new Set(
			pieces
				.filter(
					(p) =>
						disks.has(p.place) === there &&
						(!known.pieces.has(pieceKey(p)) || !knowsDisk(p.place)),
				)
				.map((p) => p.name)
				.sort(),
		),
	];
	const apps = appsOf(true);
	const lost = appsOf(false);
	const slots = DATA_SLOTS.filter((s) => disks.has(s) && !knowsDisk(s));
	const found = (
		await Promise.all(slots.map((slot) => deps.machinesOn(slot)))
	).flat();
	if (found.includes(UNSEEN_MACHINES))
		return "neod cannot see now which machines have a disk on a data disk, and the older neod would not know them. Try again when the machines answer";
	const machines = [...new Set(found)].sort();
	const docker = slots.length > 0 ? await deps.dockerPlace() : "system";
	const what = [
		...(apps.length > 0 ? [`the data of ${list(apps)}`] : []),
		...(machines.length > 0
			? [
					`the disks of the ${machines.length === 1 ? "machine" : "machines"} ${list(machines)}`,
				]
			: []),
		...(docker !== "system" && !knowsDisk(docker) ? ["Docker's images"] : []),
	];
	if (what.length === 0 && lost.length === 0) return null;
	return [
		"The older neod does not know what lies on your data disks now, and would start apps on old data",
		...(what.length > 0
			? [`Move this back to the system disk first: ${what.join("; ")}`]
			: []),
		...(lost.length > 0
			? [
					`The disk with the data of ${list(lost)} is off the list: set ${lost.length === 1 ? "that app" : "those apps"} up again first`,
				]
			: []),
	].join(". ");
}
