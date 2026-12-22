import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { OriginalStore } from "./originals.js";

let db: Db;
let store: OriginalStore;
const UUID = "11111111-1111-4111-8111-111111111111";
const row = {
	uuid: UUID,
	name: "dev",
	fromBox: "local" as const,
	toBox: "box-00000002" as const,
	volumes: [{ pool: "neo-vms", volume: "dev-disk0.qcow2", bytes: 100 }],
	bytes: 100,
	jobId: "aaaaaaaaaaaa",
	startAfter: true,
	autostart: false,
};

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	store = new OriginalStore(db, () => 5);
});
afterEach(() => db.$client.close());

describe("the originals of moved machines", () => {
	test("a row holds the volumes of its first box and the name, and a second row for the same name or UUID is refused", () => {
		store.begin(row);
		expect(store.isKept("local", "neo-vms", "dev-disk0.qcow2")).toBe(true);
		// the same names on the target are not the original's
		expect(store.isKept("box-00000002", "neo-vms", "dev-disk0.qcow2")).toBe(
			false,
		);
		expect(store.isKept("local", "neo-vms", "other.qcow2")).toBe(false);
		expect(store.nameReserved("dev")).toBe(true);
		expect(() => store.begin({ ...row, uuid: crypto.randomUUID() })).toThrow(
			/original/,
		);
		expect(() => store.begin({ ...row, name: "other" })).toThrow(/original/);
	});

	test("an update keeps what it does not name, and a removed row frees name and volumes", () => {
		store.begin(row);
		store.update(UUID, { state: "kept", xml: "<domain/>" });
		expect(store.get(UUID)).toMatchObject({
			state: "kept",
			xml: "<domain/>",
			volumes: row.volumes,
			startAfter: true,
			movedAt: 5,
		});
		store.remove(UUID);
		expect(store.nameReserved("dev")).toBe(false);
		expect(store.isKept("local", "neo-vms", "dev-disk0.qcow2")).toBe(false);
	});

	test("the view offers going back and deleting only for a move that is done", () => {
		store.begin(row);
		expect(store.views()[0]).toMatchObject({
			canGoBack: false,
			canDelete: false,
		});
		store.update(UUID, { state: "kept" });
		expect(store.views()[0]).toMatchObject({
			canGoBack: true,
			canDelete: true,
		});
	});
});
