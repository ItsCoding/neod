import { DEFAULT_DROP_SETTINGS, type DropSettings } from "@neo/shared";
import { beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import { readDropSettings, writeDropSettings } from "./drop.js";

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});

const GIB = 1024 ** 3;

describe("drop settings", () => {
	test("default to a local target, 50 GiB, 2 GB caps, 7 days, no hostname", () => {
		expect(readDropSettings(db)).toEqual({
			target: { kind: "local" },
			quotaBytes: 50 * GIB,
			defaultCapBytes: 2_000_000_000,
			defaultExpiryDays: 7,
			publicHostname: null,
		});
	});

	test("garbage in the table falls back to the defaults", () => {
		db.insert(setting)
			.values({
				key: "drop.settings",
				value: { quotaBytes: "lots" },
				updatedAt: 1,
			})
			.run();
		expect(readDropSettings(db)).toEqual(DEFAULT_DROP_SETTINGS);
	});

	test("a write is read back and a second write replaces the first", () => {
		const nas: DropSettings = {
			...DEFAULT_DROP_SETTINGS,
			target: { kind: "nas", share: "media", subdir: "drop/files" },
			quotaBytes: 200 * GIB,
			defaultExpiryDays: 14,
		};
		writeDropSettings(db, nas, 1);
		expect(readDropSettings(db)).toEqual(nas);
		writeDropSettings(db, DEFAULT_DROP_SETTINGS, 2);
		expect(readDropSettings(db)).toEqual(DEFAULT_DROP_SETTINGS);
	});

	test("the defaults are not shared between reads", () => {
		const first = readDropSettings(db);
		first.quotaBytes = 5 * GIB;
		expect(readDropSettings(db).quotaBytes).toBe(50 * GIB);
	});

	test.each([
		["a quota below 1 GiB", { quotaBytes: GIB - 1 }],
		["an expiry of 0 days", { defaultExpiryDays: 0 }],
		["an expiry of 31 days", { defaultExpiryDays: 31 }],
		[
			"a NAS subfolder with ..",
			{ target: { kind: "nas", share: "media", subdir: "a/../b" } },
		],
		[
			"a NAS subfolder with a leading slash",
			{ target: { kind: "nas", share: "media", subdir: "/etc" } },
		],
		[
			"a NAS share that is not a mount name",
			{ target: { kind: "nas", share: "../x", subdir: "" } },
		],
	])("a write refuses %s", (_name, change) => {
		expect(() =>
			writeDropSettings(
				db,
				{ ...DEFAULT_DROP_SETTINGS, ...change } as DropSettings,
				1,
			),
		).toThrow();
		expect(readDropSettings(db)).toEqual(DEFAULT_DROP_SETTINGS);
	});

	test("a NAS subfolder may be empty (the root of the share)", () => {
		const next: DropSettings = {
			...DEFAULT_DROP_SETTINGS,
			target: { kind: "nas", share: "media", subdir: "" },
		};
		writeDropSettings(db, next, 1);
		expect(readDropSettings(db).target).toEqual(next.target);
	});
});
