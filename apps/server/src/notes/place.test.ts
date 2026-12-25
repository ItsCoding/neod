import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { notesPlace } from "./place.js";

const fresh = () => {
	const db = openDb(":memory:");
	runMigrations(db);
	return db;
};

describe("which Notes this is", () => {
	test("is made once and stays", () => {
		const db = fresh();
		const first = notesPlace(db, 1);
		expect(first.length).toBeGreaterThan(20);
		expect(notesPlace(db, 2)).toBe(first);
		expect(notesPlace(fresh(), 1)).not.toBe(first);
		db.$client.close();
	});
});
