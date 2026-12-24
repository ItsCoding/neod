import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { type NewSshServer, SshServerStore } from "./store.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const clock = { now: 1000 };
	return { db, clock, store: new SshServerStore(db, () => clock.now) };
}

const server = (over: Partial<NewSshServer> = {}): NewSshServer => ({
	name: "web-02",
	address: "192.168.1.50",
	port: 22,
	user: "user",
	...over,
});

describe("SshServerStore", () => {
	test("insert gives an id of the target form, the defaults and the times", () => {
		const { store } = setup();
		const row = store.insert(server());
		expect(row.id).toMatch(/^srv-[0-9a-f]{8}$/);
		expect(row).toMatchObject({
			signIn: "key",
			keySource: "own",
			keep: "auto",
			passwordEpoch: 0,
			colour: "blue",
			createdAt: 1000,
			updatedAt: 1000,
		});
		expect(store.get(row.id)).toEqual(row);
		expect(store.require(row.id)).toEqual(row);
	});

	test("an unknown id", () => {
		const { store } = setup();
		expect(store.get("srv-00000000")).toBeUndefined();
		expect(() => store.require("srv-00000000")).toThrow(
			new NeoError("NOT_FOUND", "There is no such server"),
		);
		expect(() => store.update("srv-00000000", { name: "x" })).toThrow(
			"There is no such server",
		);
	});

	test("update changes the fields and the time; the list is in the order of the names", () => {
		const { store, clock } = setup();
		const b = store.insert(server({ name: "b" }));
		store.insert(server({ name: "C" }));
		store.insert(server({ name: "a" }));
		expect(store.list().map((r) => r.name)).toEqual(["a", "b", "C"]);
		clock.now = 2000;
		expect(store.update(b.id, { address: "192.168.1.51" })).toMatchObject({
			address: "192.168.1.51",
			createdAt: 1000,
			updatedAt: 2000,
		});
	});

	test("a name is taken whatever its case, at insert and at update", () => {
		const { store } = setup();
		const a = store.insert(server({ name: "Web-02" }));
		const b = store.insert(server({ name: "db-01" }));
		expect(() => store.insert(server({ name: "web-02" }))).toThrow(
			"A server named web-02 is already saved.",
		);
		expect(() => store.update(b.id, { name: "WEB-02" })).toThrow(
			"A server named WEB-02 is already saved.",
		);
		// its own name in another case is no clash
		expect(store.update(a.id, { name: "web-02" }).name).toBe("web-02");
	});

	test("at most 100 servers", () => {
		const { store } = setup();
		for (let i = 0; i < 100; i += 1) store.insert(server({ name: `s${i}` }));
		expect(() => store.insert(server({ name: "one-more" }))).toThrow(
			"100 servers are saved. Remove one first.",
		);
		expect(store.list()).toHaveLength(100);
	});

	test("usedAsJumpBy names the servers behind a jump host; delete removes the row", () => {
		const { store } = setup();
		const jump = store.insert(server({ name: "bastion" }));
		const web = store.insert(server({ name: "web-02", jumpId: jump.id }));
		const db1 = store.insert(server({ name: "db-01", jumpId: jump.id }));
		expect(store.usedAsJumpBy(jump.id).map((r) => r.id)).toEqual([
			db1.id,
			web.id,
		]);
		expect(store.usedAsJumpBy(web.id)).toEqual([]);
		store.delete(web.id);
		expect(store.get(web.id)).toBeUndefined();
		expect(store.usedAsJumpBy(jump.id).map((r) => r.id)).toEqual([db1.id]);
	});

	test("a transaction that fails leaves nothing", () => {
		const { store } = setup();
		const row = store.insert(server());
		expect(() =>
			store.transaction(() => {
				store.update(row.id, { address: "192.168.1.60" });
				throw new Error("stop");
			}),
		).toThrow("stop");
		expect(store.get(row.id)?.address).toBe("192.168.1.50");
	});
});

describe("the colour read back", () => {
	test("an own colour is kept; one no way in would take reads as blue", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const store = new SshServerStore(db);
		const row = store.insert(server({ colour: "#a1b2c3" }));
		expect(store.require(row.id).colour).toBe("#a1b2c3");
		db.$client.prepare("UPDATE ssh_server SET colour = 'red;'").run();
		expect(store.require(row.id).colour).toBe("blue");
		expect(store.list().map((r) => r.colour)).toEqual(["blue"]);
		db.$client.close();
	});
});
