import { DEFAULT_LAN_SETTINGS } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import {
	clearGraph,
	readGraph,
	readHeartbeat,
	readLanSettings,
	readLearningUntil,
	writeGraph,
	writeHeartbeat,
	writeLanSettings,
	writeLearningUntil,
} from "./settings.js";

const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.$client.close();
});
function fresh() {
	const db = openDb(":memory:");
	dbs.push(db);
	runMigrations(db);
	return db;
}

describe("settings", () => {
	test("defaults, a write and a read back", () => {
		const db = fresh();
		expect(readLanSettings(db)).toEqual(DEFAULT_LAN_SETTINGS);
		expect(DEFAULT_LAN_SETTINGS).toEqual({
			sweepMinutes: 5,
			mutePrivate: false,
		});
		writeLanSettings(db, { sweepMinutes: 0, mutePrivate: true }, 1);
		expect(readLanSettings(db)).toEqual({ sweepMinutes: 0, mutePrivate: true });
	});

	test("a stored value that no longer validates falls back to the defaults; a bad write is refused", () => {
		const db = fresh();
		db.insert(setting)
			.values({
				key: "lan.settings",
				value: { sweepMinutes: 999 },
				updatedAt: 1,
			})
			.run();
		expect(readLanSettings(db)).toEqual(DEFAULT_LAN_SETTINGS);
		expect(() =>
			writeLanSettings(db, { sweepMinutes: 61, mutePrivate: false }, 1),
		).toThrow();
	});

	test("learning end, heartbeat and graph", () => {
		const db = fresh();
		expect(readLearningUntil(db)).toBeNull();
		expect(readHeartbeat(db)).toBeNull();
		expect(readGraph(db)).toEqual({});
		writeLearningUntil(db, 500, 1);
		writeHeartbeat(db, 77, 1);
		writeGraph(db, { neo: { x: 1, y: 2 } }, 1);
		expect(readLearningUntil(db)).toBe(500);
		expect(readHeartbeat(db)).toBe(77);
		expect(readGraph(db)).toEqual({ neo: { x: 1, y: 2 } });
		clearGraph(db);
		expect(readGraph(db)).toEqual({});
	});
});
