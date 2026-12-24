import { mockDrives } from "@neo/host";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { MOCK_BOX_ID } from "../boxes/mock.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { diskDrive, diskDriveDay } from "../db/schema.js";
import { createDriveHealth } from "../disk/health/wire.js";
import { driveKey } from "./contract.js";
import { seedMockDrives } from "./mock-seed.js";
import { DiskUseService } from "./service.js";

// What the mock host has written before it was started: the days of Disk > Drives in development and end-to-end specs.

const NOW = new Date(2026, 11, 24, 14, 20).getTime();
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function make(over: Partial<Parameters<typeof seedMockDrives>[1]> = {}) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const seed = () =>
		seedMockDrives(db, {
			host: "mock",
			scenario: "healthy",
			secondBox: true,
			now: NOW,
			...over,
		});
	seed();
	const counts = new DiskUseService({
		db,
		source: () => {
			throw new Error("not looked at");
		},
		boxes: () => [],
		clock: () => NOW,
		log: () => {},
		onError: () => {},
	});
	const [system] = mockDrives({ usb: false, at: NOW }).drives;
	const [second] = mockDrives({ usb: false, at: NOW, secondBox: true }).drives;
	const key = driveKey("local", system?.id ?? "");
	const boxKey = driveKey(MOCK_BOX_ID, second?.id ?? "");
	return { db, seed, counts, key, boxKey };
}

describe("seedMockDrives", () => {
	test("30 full days before today for this box and the second one", () => {
		const t = make();
		expect(t.counts.rate("local", t.key, 30)).toEqual({
			fullDays: 30,
			bytesPerDay: 40e9,
		});
		expect(t.counts.rate(MOCK_BOX_ID, t.boxKey, 30)).toEqual({
			fullDays: 30,
			bytesPerDay: 90e9,
		});
		// today is for the counting
		expect(t.counts.driveDays("local", t.key, 30).at(-1)?.writtenBytes).toBe(
			null,
		);
		expect(t.counts.ownCount("local", t.key)).toEqual({
			bytes: 30 * 40e9,
			countedSince: new Date(2026, 10, 24).getTime(),
		});
	});

	test("twodays has two", () => {
		const t = make({ scenario: "twodays" });
		expect(t.counts.rate("local", t.key, 30).fullDays).toBe(2);
	});

	test("nothing on a real host, without the second box for it, or a second time", () => {
		expect(make({ host: "real" }).db.select().from(diskDriveDay).all()).toEqual(
			[],
		);
		const alone = make({ secondBox: false });
		expect(
			alone.db
				.select()
				.from(diskDrive)
				.where(eq(diskDrive.box, MOCK_BOX_ID))
				.all(),
		).toEqual([]);
		const before = alone.db.select().from(diskDriveDay).all();
		alone.seed();
		expect(alone.db.select().from(diskDriveDay).all()).toEqual(before);
	});

	test("boxoff: what the second box said yesterday at 21:40 is there", () => {
		const t = make({ scenario: "boxoff" });
		const health = createDriveHealth({
			db: t.db,
			local: { call: (async () => ({ drives: [], at: NOW })) as never },
			boxes: {
				list: () => [
					{ id: MOCK_BOX_ID, name: "box-2", color: "teal", link: "offline" },
				],
				connection: () => {
					throw new Error("it is away");
				},
				onChange: () => () => {},
			},
			counts: t.counts,
			clock: () => NOW,
			onError: () => {},
		});
		const list = health.list();
		const read = new Date(2026, 11, 23, 21, 40).getTime();
		expect(list.boxes.at(-1)).toMatchObject({
			away: { why: "offline", lastAt: read },
		});
		expect(list.drives).toMatchObject([
			{
				box: MOCK_BOX_ID,
				title: "NVMe SSD 1 TB",
				health: "healthy",
				readAt: read,
				fullDays: 30,
			},
		]);
		expect(list.drives[0]?.days.at(-2)?.writtenBytes).toBe(71e9);
		expect(JSON.stringify(list)).not.toContain("S5MOCK");
	});
});
