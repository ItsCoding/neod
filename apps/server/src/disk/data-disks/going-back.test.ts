import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { dataDisk, stack, stackData } from "../../db/schema.js";
import { UNSEEN_MACHINES } from "../../machines/places.js";
import { leftBehind } from "./going-back.js";

let dir: string;
let db: Db;
let machines: string[];
let docker: string;
let moving: string[];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-going-back-"));
	db = openDb(join(dir, "neo.db"));
	runMigrations(db);
	machines = [];
	docker = "system";
	moving = [];
});
afterEach(() => {
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const disk = (diskId = "a".repeat(32)) => {
	db.delete(dataDisk).run();
	db.insert(dataDisk)
		.values({
			slot: "disk1",
			name: "Media",
			diskId,
			fsType: "ext4",
			fsUuid: "u1",
			driveId: "d1",
			removable: false,
			origin: "kept",
			finished: true,
			createdAt: 1,
		})
		.run();
};
const app = (
	name: string,
	place = "disk1",
	volume: string | null = `${name}_db.${place}.1`,
) => {
	db.insert(stack)
		.values({
			id: `id-${name}`,
			name,
			sourceKind: "inline",
			source: {},
			tags: [],
			autoDeploy: {},
			restartPolicy: "unless-stopped",
			hooks: [],
			limits: {},
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
	db.insert(stackData)
		.values({
			stackId: `id-${name}`,
			item: "vol-db-00000001",
			kind: "volume",
			key: "db",
			place: place as "disk1",
			volume,
			path: null,
			at: 1,
		})
		.run();
};
const copy = async (name = "copy.db") => {
	const path = join(dir, name);
	await db.$client.backup(path);
	return path;
};
/** The database of a neod from before data disks. */
const oldCopy = () => {
	const path = join(dir, "old.db");
	const old = new Database(path);
	old.exec("create table if not exists stack (id text)");
	old.close();
	return path;
};
const why = (path: string | null) =>
	leftBehind(
		{
			db,
			machinesOn: async (slot) => (slot === "disk1" ? machines : []),
			dockerPlace: async () => docker,
			moving: () => moving,
		},
		path,
	);

test("nothing is in the way without a data disk, or while nothing lies on one", async () => {
	machines = [UNSEEN_MACHINES];
	expect(await why(oldCopy())).toBeNull();
	machines = [];
	disk();
	expect(await why(oldCopy())).toBeNull();
	app("web", "system", null);
	expect(await why(oldCopy())).toBeNull();
});

test("everything that an older neod does not know there is named, with what to do", async () => {
	disk();
	app("shop");
	app("immich");
	machines = ["win11", "dev"];
	docker = "disk1";
	const said =
		"The data of immich and shop was moved and lies in new volumes now, also when it is on the system disk again. The older neod does not know them and would start these apps on old data or on none. Stay on this version while you have them. The older neod does not know what lies on your data disks. Move this back to the system disk first: the disks of the machines dev and win11; Docker's images";
	expect(await why(oldCopy())).toBe(said);
	// no copy, or one that is no database, knows nothing either
	expect(await why(null)).toBe(said);
	writeFileSync(join(dir, "broken.db"), "x");
	expect(await why(join(dir, "broken.db"))).toBe(said);
});

test("a copy that knows all of it is no reason to refuse; what was moved since is", async () => {
	disk();
	app("shop");
	machines = ["dev"];
	docker = "disk1";
	const path = await copy();
	expect(await why(path)).toBeNull();
	app("immich");
	expect(await why(path)).toMatch(/^The data of immich was moved/);
	// nothing is left beside the copy
	expect(readdirSync(dir).filter((f) => f.startsWith("copy.db"))).toEqual([
		"copy.db",
	]);
});

test("another disk at the same place is not the one the copy knows", async () => {
	disk();
	app("shop");
	const path = await copy();
	disk("b".repeat(32));
	expect(await why(path)).toMatch(/^The data of shop was moved/);
	// taken off the list
	db.delete(dataDisk).run();
	expect(await why(path)).toMatch(/^The data of shop was moved/);
});

test("an app moved back to the system disk has a new volume, which the older neod does not know either", async () => {
	app("shop", "system");
	// also when no data disk is left
	expect(await why(oldCopy())).toMatch(
		/^The data of shop was moved .* would start this app on old data or on none\. Stay on this version while you have it$/,
	);
	const path = await copy();
	expect(await why(path)).toBeNull();
	db.update(stackData).set({ volume: "shop_db.system.2" }).run();
	expect(await why(path)).toMatch(/^The data of shop was moved/);
});

test("a second move to the same disk is not the one the copy knows", async () => {
	disk();
	app("shop");
	const path = await copy();
	db.update(stackData).set({ volume: "shop_db.disk1.2" }).run();
	expect(await why(path)).toMatch(/^The data of shop was moved/);
});

test("what cannot be told is not taken for nothing, and a move is waited for", async () => {
	disk();
	machines = [UNSEEN_MACHINES];
	expect(await why(oldCopy())).toMatch(/cannot see now which machines/);
	moving = ["shop", "shop"];
	expect(await why(oldCopy())).toBe(
		"neod still moves the data of shop. Wait until that is done, then go back",
	);
});
