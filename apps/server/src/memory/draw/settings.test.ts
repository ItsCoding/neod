import { beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import { addOlder, readDrawSettings, writeDrawSettings } from "./settings.js";

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});

const off = {
	on: false,
	model: "claude-sonnet-5-5",
	limitUsd: 10,
	chats: true,
} as const;

describe("the settings of drawing", () => {
	test("start switched off, with 10 dollars", () => {
		expect(readDrawSettings(db)).toEqual({ ...off, since: null, older: [] });
	});

	test("switching on notes the time, and only that", () => {
		writeDrawSettings(db, { ...off, on: true }, 100);
		expect(readDrawSettings(db)).toMatchObject({ on: true, since: 100 });
		writeDrawSettings(db, { ...off, on: true, limitUsd: 3 }, 200);
		expect(readDrawSettings(db)).toMatchObject({ limitUsd: 3, since: 100 });
	});

	test("switched off and on again, it counts from then, and older sessions are asked for anew", () => {
		writeDrawSettings(db, { ...off, on: true }, 100);
		addOlder(db, "p1", 110);
		addOlder(db, "p1", 110);
		expect(readDrawSettings(db).older).toEqual(["p1"]);
		writeDrawSettings(db, off, 200);
		writeDrawSettings(db, { ...off, on: true }, 300);
		expect(readDrawSettings(db)).toMatchObject({ since: 300, older: [] });
	});

	test("a setting that does not read is switched off", () => {
		db.insert(setting)
			.values({
				key: "memory.draw",
				value: { v: 2, on: true } as never,
				updatedAt: 1,
			})
			.run();
		expect(readDrawSettings(db)).toMatchObject({ on: false, since: null });
	});
});
