import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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
	test("what a move noted beside its row goes with the row, and a new move starts with nothing", () => {
		store.begin(row);
		store.setFacts(UUID, { original: {}, lost: ["tpm"] });
		store.addNote({
			kind: "ran",
			uuid: UUID,
			name: "dev",
			box: "local",
			text: "it ran",
		});
		store.remove(UUID);
		expect(store.facts(UUID)).toBeNull();
		expect(store.notes()).toEqual([]);
		// left behind by a panel that died between the two writes
		store.setFacts(UUID, { lost: ["tpm"] });
		store.begin(row);
		expect(store.facts(UUID)).toBeNull();
	});

	test("one damaged note hides only itself", () => {
		store.begin(row);
		store.setFacts(UUID, { lost: ["tpm"] });
		db.$client
			.prepare(
				"update setting set value = json_set(value, '$.other', 'broken') where key = 'box.move.firmware'",
			)
			.run();
		expect(store.facts(UUID)?.lost).toEqual(["tpm"]);
		expect(store.facts("other")).toBeNull();
	});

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

describe("one party acts on a move at a time", () => {
	test("a claim is refused while another party holds it, and can be taken again after it was let go", () => {
		const first = store.claim(UUID);
		expect(first).not.toBeNull();
		expect(store.isActing(UUID)).toBe(true);
		expect(store.claim(UUID)).toBeNull();
		// another move is not affected
		expect(store.claim("22222222-2222-4222-8222-222222222222")).not.toBeNull();
		first?.();
		first?.();
		expect(store.isActing(UUID)).toBe(false);
		expect(store.claim(UUID)).not.toBeNull();
	});

	test("a second store (a restarted panel) has no claims of the first", () => {
		store.claim(UUID);
		expect(new OriginalStore(db).claim(UUID)).not.toBeNull();
	});
});

describe("the row is on disk before anything depends on it", () => {
	/** The calls of `pragma` and the writes between them, in order. */
	function record() {
		const events: string[] = [];
		const real = db.$client.pragma.bind(db.$client);
		vi.spyOn(db.$client, "pragma").mockImplementation(((
			text: string,
			opts?: unknown,
		) => {
			events.push(`pragma ${text}`);
			return real(text, opts as never);
		}) as never);
		return events;
	}

	test("a write runs under synchronous = FULL and the setting goes back to what it was; the setting of the database is not changed", () => {
		expect(db.$client.pragma("synchronous", { simple: true })).toBe(1);
		const events = record();
		store.begin(row);
		store.update(UUID, { state: "moving", xml: "<domain/>" });
		store.remove(UUID);
		const writes = events.filter((e) => e !== "pragma synchronous");
		expect(writes).toEqual([
			"pragma synchronous = FULL",
			"pragma synchronous = 1",
			"pragma synchronous = FULL",
			"pragma synchronous = 1",
			"pragma synchronous = FULL",
			"pragma synchronous = 1",
		]);
		expect(db.$client.pragma("synchronous", { simple: true })).toBe(1);
	});

	test("the setting goes back when the write fails", () => {
		store.begin(row);
		vi.spyOn(db, "update").mockImplementation(() => {
			throw new Error("disk full");
		});
		expect(() => store.update(UUID, { state: "moving" })).toThrow(/disk full/);
		expect(db.$client.pragma("synchronous", { simple: true })).toBe(1);
	});
});
