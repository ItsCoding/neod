import {
	DEFAULT_TARGETS,
	MAX_TARGETS,
	TargetInput,
	type TargetValue,
} from "@neo/shared";
import { beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { TargetStore } from "./targets.js";

let db: Db;
let store: TargetStore;
let n: number;

const value = (over: object = {}): TargetValue =>
	TargetInput.parse({
		name: `target ${++n}`,
		kind: "tcp",
		group: "network",
		host: "192.168.1.20",
		port: 443,
		...over,
	});

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	n = 0;
	let id = 0;
	store = new TargetStore(
		db,
		() => 1_000,
		() => `id${++id}`,
	);
});

describe("TargetStore defaults", () => {
	test("the first start writes the defaults in order, marked as defaults", () => {
		expect(store.seedOnce()).toBe(true);
		const list = store.list();
		expect(list.map((t) => t.id)).toEqual(DEFAULT_TARGETS.map((d) => d.id));
		expect(list.every((t) => t.isDefault)).toBe(true);
		expect(list.map((t) => t.position)).toEqual(list.map((_, i) => i));
		expect(list.filter((t) => t.group === "internet")).toHaveLength(3);
	});

	test("a default the owner deletes stays deleted after a restart, and comes back on request under its id", () => {
		store.seedOnce();
		store.remove("default-nas");
		expect(store.seedOnce()).toBe(false);
		expect(store.list().map((t) => t.id)).not.toContain("default-nas");
		expect(store.resetDefaults()).toBe(1);
		expect(store.list().map((t) => t.id)).toContain("default-nas");
		expect(store.resetDefaults()).toBe(0);
	});

	test("a database that already has targets is not seeded over", () => {
		store.create(value({ name: "mine" }));
		store.seedOnce();
		expect(store.list().map((t) => t.name)).toEqual(["mine"]);
	});

	test("a default whose name another target took comes back with a suffix", () => {
		store.seedOnce();
		store.remove("default-nas");
		store.create(value({ name: "NAS" }));
		store.resetDefaults();
		expect(store.get("default-nas")?.name).toBe("NAS (default)");
	});
});

describe("TargetStore CRUD", () => {
	test("creates at the end, reads, updates and removes", () => {
		const a = store.create(value({ name: "A" }));
		const b = store.create(value({ name: "B" }));
		expect(store.list().map((t) => t.name)).toEqual(["A", "B"]);
		expect(b.position).toBeGreaterThan(a.position);
		expect(a.isDefault).toBe(false);
		const next = store.update(a.id, value({ name: "A2", port: 8443 }));
		expect(next).toMatchObject({
			id: a.id,
			name: "A2",
			port: 8443,
			position: a.position,
		});
		expect(store.remove(a.id).name).toBe("A2");
		expect(store.get(a.id)).toBeUndefined();
	});

	test("refuses a second target with the same name (any case), and at most 30", () => {
		store.create(value({ name: "NAS web" }));
		expect(() => store.create(value({ name: "nas WEB" }))).toThrow(
			/another target has that name/i,
		);
		for (let i = 1; i < MAX_TARGETS; i += 1) store.create(value());
		expect(store.list()).toHaveLength(MAX_TARGETS);
		expect(() => store.create(value())).toThrow(/at most 30/i);
	});

	test("update and remove of an unknown id are NOT_FOUND; renaming onto another target is a CONFLICT", () => {
		const a = store.create(value({ name: "A" }));
		store.create(value({ name: "B" }));
		expect(() => store.update("nope", value())).toThrow(/no such target/i);
		expect(() => store.remove("nope")).toThrow(/no such target/i);
		expect(() => store.update(a.id, value({ name: "b" }))).toThrow(
			/another target/i,
		);
		// keeping its own name is fine
		expect(store.update(a.id, value({ name: "A" })).name).toBe("A");
	});
});

describe("TargetStore settings", () => {
	test("the quorum is 2 until it is set, survives a reread, and bad stored values fall back", () => {
		expect(store.settings()).toEqual({ quorum: 2 });
		expect(store.setSettings({ quorum: 3 })).toEqual({ quorum: 3 });
		expect(new TargetStore(db, () => 1).settings()).toEqual({ quorum: 3 });
		db.$client
			.prepare(
				"update setting set value = '{\"quorum\":\"x\"}' where key = 'connectivity.settings'",
			)
			.run();
		expect(store.settings()).toEqual({ quorum: 2 });
	});
});
