import { createMockVm } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { boxMachine } from "../db/schema.js";
import { BoxMachineStore } from "./machines.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function fresh() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	let now = 100;
	return { db, store: new BoxMachineStore(db, () => now++) };
}

describe("the last list of a box", () => {
	test("is kept per box and read back as the machines it was", async () => {
		const { store } = fresh();
		const list = await createMockVm().list();
		store.save("box-00000001", list);
		store.save("box-00000002", list.slice(0, 1));
		expect(store.load("box-00000001")).toEqual(list);
		expect(store.load("box-00000002")).toHaveLength(1);
		expect(store.load("box-00000003")).toEqual([]);
	});

	test("a stored list, even an empty one, is known; nothing stored is not", async () => {
		const { store, db } = fresh();
		expect(store.has("box-00000001")).toBe(false);
		store.save("box-00000001", []);
		expect(store.has("box-00000001")).toBe(true);
		db.insert(boxMachine)
			.values({ boxId: "box-00000002", machines: "{nope", seenAt: 1 })
			.run();
		expect(store.has("box-00000002")).toBe(false);
		store.forget("box-00000001");
		expect(store.has("box-00000001")).toBe(false);
	});

	test("a new list replaces the old one, and forget removes it", async () => {
		const { store, db } = fresh();
		const list = await createMockVm().list();
		store.save("box-00000001", list);
		store.save("box-00000001", list.slice(0, 2));
		expect(store.load("box-00000001")).toHaveLength(2);
		expect(db.select().from(boxMachine).all()).toHaveLength(1);
		store.forget("box-00000001");
		expect(store.load("box-00000001")).toEqual([]);
	});

	test("a row that is damaged gives nothing, and a machine that does not fit is dropped", async () => {
		const { store, db } = fresh();
		const [one] = await createMockVm().list();
		db.insert(boxMachine)
			.values({
				boxId: "box-00000001",
				machines: JSON.stringify([one, { name: "broken" }, 7]),
				seenAt: 1,
			})
			.run();
		expect(store.load("box-00000001")).toEqual([one]);
		db.insert(boxMachine)
			.values({ boxId: "box-00000002", machines: "{nope", seenAt: 1 })
			.run();
		expect(store.load("box-00000002")).toEqual([]);
		db.insert(boxMachine)
			.values({ boxId: "box-00000003", machines: '{"a":1}', seenAt: 1 })
			.run();
		expect(store.load("box-00000003")).toEqual([]);
	});
});
