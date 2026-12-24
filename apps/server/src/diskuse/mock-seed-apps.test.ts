import { mockDriveHistory } from "@neo/host";
import { describe, expect, test } from "vitest";
import { hostZone } from "../backups/time.js";
import { MOCK_BOX_ID } from "../boxes/mock.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { diskAppDay } from "../db/schema.js";
import { dayKey, shiftDay } from "./days.js";
import { seedMockDiskApps } from "./mock-seed-apps.js";

const NOW = Date.UTC(2026, 11, 24, 14, 20);
const TODAY = dayKey(NOW, hostZone());

function seeded(o: Partial<Parameters<typeof seedMockDiskApps>[1]> = {}) {
	const db = openDb(":memory:");
	runMigrations(db);
	seedMockDiskApps(db, {
		host: "mock",
		scenario: "healthy",
		secondBox: true,
		now: NOW,
		...o,
	});
	const rows = db.select().from(diskAppDay).all();
	db.$client.close();
	return rows;
}

const written = (rows: ReturnType<typeof seeded>, box: string, app?: string) =>
	rows
		.filter((r) => r.box === box && (app === undefined || r.app === app))
		.reduce((sum, r) => sum + r.writeBytes, 0);

describe("seedMockDiskApps", () => {
	test("30 days before today for both boxes, about what their drives were written to", () => {
		const rows = seeded();
		expect(new Set(rows.map((r) => r.box))).toEqual(
			new Set(["local", MOCK_BOX_ID]),
		);
		const days = [...new Set(rows.map((r) => r.day))].sort();
		expect(days).toHaveLength(30);
		expect(days[0]).toBe(shiftDay(TODAY, -30));
		expect(days.at(-1)).toBe(shiftDay(TODAY, -1));
		for (const [box, where] of [
			["local", "local"],
			[MOCK_BOX_ID, "second"],
		] as const) {
			const drives = mockDriveHistory("healthy")
				.filter((h) => h.box === where)
				.flatMap((h) => h.days)
				.reduce((a, b) => a + b, 0);
			expect(written(rows, box) / drives).toBeCloseTo(1, 1);
		}
	});

	test("in the worn situation one machine writes most", () => {
		const rows = seeded({ scenario: "worn" });
		expect(
			written(rows, "local", "dev-debian-01") / written(rows, "local"),
		).toBeGreaterThan(0.7);
		const usual = seeded();
		expect(
			written(usual, "local", "dev-debian-01") / written(usual, "local"),
		).toBeLessThan(0.5);
	});

	test("two days where neod has counted for two days", () => {
		const rows = seeded({ scenario: "twodays" });
		expect(new Set(rows.map((r) => r.day)).size).toBe(2);
	});

	test("nothing without the mock host, when counting is to start afresh, or over rows that are there", () => {
		expect(seeded({ host: "real" })).toEqual([]);
		expect(seeded({ fresh: true })).toEqual([]);
		const db = openDb(":memory:");
		runMigrations(db);
		const o = {
			host: "mock",
			scenario: "healthy",
			secondBox: false,
			now: NOW,
		} as const;
		seedMockDiskApps(db, o);
		const first = db.select().from(diskAppDay).all().length;
		seedMockDiskApps(db, o);
		expect(db.select().from(diskAppDay).all()).toHaveLength(first);
		db.$client.close();
	});
});
