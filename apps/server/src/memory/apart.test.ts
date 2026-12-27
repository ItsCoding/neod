import { randomUUID } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryDevice, memoryProject } from "../db/schema.js";
import { createApartList, noteApartUnknown } from "./apart-list.js";
import { isApart } from "./pages/input.js";
import { createProjects } from "./projects.js";
import { deviceScope } from "./search.js";
import { makeStorage, type StorageHarness } from "./test-support.js";

// "Keep to itself": which projects it takes, and that a database a restore brought back keeps what was kept. Made-up
// projects only.

let h: StorageHarness;
let told: [string, boolean][];
beforeEach(async () => {
	h = await makeStorage();
	told = [];
	for (const id of ["d1", "d2"])
		h.db
			.insert(memoryDevice)
			.values({
				id,
				name: id,
				platform: "linux",
				tokenId: `token-${id}`,
				createdAt: 1,
			})
			.run();
});
afterEach(async () => {
	await h.cleanup();
});

const start = () =>
	createProjects({
		db: h.db,
		clock: h.clock,
		moveActivity: () => {},
		apart: createApartList(h.dir),
		apartChanged: (project, apart) => void told.push([project, apart]),
	});
type Projects = ReturnType<typeof start>;

const rows = () => h.db.select().from(memoryProject).all();
const apartIds = () =>
	rows()
		.filter((p) => p.apart)
		.map((p) => p.id);
const answer = (
	projects: Projects,
	device: string,
	localId: string,
	repository?: string,
) =>
	projects.answer(device, {
		v: 1,
		localId,
		name: "garden-planner",
		answer: "yes",
		...(repository && { repository }),
	}) && projects.approved(device, localId)?.id;
/** The database as a backup from before the switch holds it. */
const restore = () => h.db.update(memoryProject).set({ apart: false }).run();

const REPOSITORY = "git@example.com:user/garden.git";

describe("keep to itself", () => {
	test("is off for a new project and is switched for one and back", () => {
		const projects = start();
		const id = answer(projects, "d1", randomUUID()) as string;
		expect(apartIds()).toEqual([]);
		projects.keepApart(id, true);
		expect(apartIds()).toEqual([id]);
		projects.keepApart(id, false);
		expect(apartIds()).toEqual([]);
		expect(told).toEqual([
			[id, true],
			[id, false],
		]);
	});

	test("takes a folder of its repository that comes later", () => {
		const projects = start();
		const first = answer(projects, "d1", randomUUID(), REPOSITORY) as string;
		projects.keepApart(first, true);
		const second = answer(projects, "d2", randomUUID(), REPOSITORY) as string;
		expect(rows().find((p) => p.id === second)?.apart).toBe(true);
		expect(rows().filter((p) => !p.apart)).toEqual([]);
	});

	test("notes the switch also for a project that takes it from its repository", () => {
		const projects = start();
		const first = answer(projects, "d1", randomUUID(), REPOSITORY) as string;
		projects.keepApart(first, true);
		const local = randomUUID();
		answer(projects, "d2", local, REPOSITORY);
		expect(createApartList(h.dir).folder("d2", local)).toBe(true);
	});

	test("holds again after a restore, also for a project made anew from the folder", async () => {
		const projects = start();
		const folder = randomUUID();
		const id = answer(projects, "d1", folder) as string;
		projects.keepApart(id, true);
		expect(await readFile(join(h.dir, "apart.jsonl"), "utf8")).not.toContain(
			"garden-planner",
		);
		restore();
		start().enforceApart();
		expect(apartIds()).toEqual([id]);
		// a database from before the project: the folder makes it again
		h.db.delete(memoryProject).where(eq(memoryProject.id, id)).run();
		const again = start();
		again.enforceApart();
		const next = answer(again, "d1", folder) as string;
		expect(apartIds()).toEqual([next]);
	});

	test("what the owner let go again stays let go after a restore", () => {
		const projects = start();
		const folder = randomUUID();
		const id = answer(projects, "d1", folder) as string;
		projects.keepApart(id, true);
		projects.keepApart(id, false);
		restore();
		const again = start();
		again.enforceApart();
		expect(apartIds()).toEqual([]);
		answer(again, "d1", folder);
		expect(apartIds()).toEqual([]);
	});

	test("changes nothing where it cannot be written down", () => {
		const projects = createProjects({
			db: h.db,
			clock: h.clock,
			moveActivity: () => {},
			apart: {
				...createApartList(h.dir),
				record: () => false,
			},
		});
		const id = answer(projects, "d1", randomUUID()) as string;
		expect(() => projects.keepApart(id, true)).toThrow(/noted down/);
		expect(apartIds()).toEqual([]);
	});
});

describe("a list of switches that cannot be read", () => {
	const spoil = () => appendFile(join(h.dir, "apart.jsonl"), "\n{broken\n");

	test("is told apart from one that was never written", async () => {
		expect(createApartList(h.dir).damaged()).toBe(false);
		createApartList(h.dir).record({
			project: "p1",
			folders: [],
			apart: true,
			at: 1,
		});
		expect(createApartList(h.dir).damaged()).toBe(false);
		await spoil();
		const list = createApartList(h.dir);
		expect(list.damaged()).toBe(true);
		list.begin();
		expect(list.damaged()).toBe(false);
		expect(createApartList(h.dir).last()).toMatchObject([{ project: "p1" }]);
		expect(
			await readFile(join(h.dir, "apart.jsonl.damaged"), "utf8"),
		).toContain("{broken");
	});

	test("keeps every project to itself until that is noted as over", () => {
		const projects = start();
		const id = answer(projects, "d1", randomUUID()) as string;
		const sees = () => deviceScope(h.db, projects, "d1").projects;
		expect(sees()).toEqual([id]);
		noteApartUnknown(h.db, true, 1);
		expect(sees()).toEqual([]);
		expect(isApart(h.db, id)).toBe(true);
		noteApartUnknown(h.db, false, 2);
		expect(sees()).toEqual([id]);
	});
});
