import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import {
	readDockerRetention,
	writeDockerRetention,
} from "./docker-retention.js";

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});

describe("docker retention settings", () => {
	test("default to today's values: 50 deployments, 90 days, 20 revisions", () => {
		expect(readDockerRetention(db)).toEqual({
			deployCount: 50,
			deployDays: 90,
			revisionsKept: 20,
		});
	});

	test("a write is read back and a second write replaces the first", () => {
		writeDockerRetention(
			db,
			{ deployCount: 10, deployDays: 30, revisionsKept: 5 },
			1,
		);
		expect(readDockerRetention(db)).toEqual({
			deployCount: 10,
			deployDays: 30,
			revisionsKept: 5,
		});
		writeDockerRetention(
			db,
			{ deployCount: 200, deployDays: 365, revisionsKept: 100 },
			2,
		);
		expect(readDockerRetention(db)).toEqual({
			deployCount: 200,
			deployDays: 365,
			revisionsKept: 100,
		});
		const rows = db
			.select()
			.from(setting)
			.where(eq(setting.key, "docker.retention"))
			.all();
		expect(rows).toHaveLength(1);
	});

	test("a stored value that no longer validates falls back to the defaults", () => {
		db.insert(setting)
			.values({
				key: "docker.retention",
				value: { deployCount: 9999 },
				updatedAt: 1,
			})
			.run();
		expect(readDockerRetention(db)).toEqual({
			deployCount: 50,
			deployDays: 90,
			revisionsKept: 20,
		});
	});

	test.each([
		{ deployCount: 9, deployDays: 90, revisionsKept: 20 },
		{ deployCount: 201, deployDays: 90, revisionsKept: 20 },
		{ deployCount: 50, deployDays: 6, revisionsKept: 20 },
		{ deployCount: 50, deployDays: 366, revisionsKept: 20 },
		{ deployCount: 50, deployDays: 90, revisionsKept: 4 },
		{ deployCount: 50, deployDays: 90, revisionsKept: 101 },
		{ deployCount: 50.5, deployDays: 90, revisionsKept: 20 },
	])("refuses an out-of-bounds write %j", (next) => {
		expect(() => writeDockerRetention(db, next, 1)).toThrow();
		expect(readDockerRetention(db).deployCount).toBe(50);
	});
});
