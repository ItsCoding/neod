import { readFileSync } from "node:fs";
import {
	AttentionItem,
	type BoxView,
	type Drive,
	type DriveDay,
	DriveHealthList,
	DriveHealthView,
	type DriveReading,
	DriveValues,
	NeoError,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { diskDrive, diskDriveDay } from "../../db/schema.js";
import { type DriveCounts, driveKey } from "../../diskuse/contract.js";
import { DriveHealthService, driveTitleOf, shortLifeAfter } from "./service.js";
import { emptyReading, readSmart } from "./smart-json.js";

const MIB32 = 32 * 2 ** 20;
const DAY = 86_400_000;
const SERIAL = "SERIAL0001";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	vi.useRealTimers();
});

const drive = (name: string, over: Partial<Drive> = {}): Drive => ({
	id: `Example-${SERIAL}-${name}`,
	path: `/dev/${name}`,
	model: "Example SSD",
	vendor: null,
	serial: `${SERIAL}-${name}`,
	bus: "sata",
	sizeBytes: 512_110_190_592,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "11111111-2222-3333-4444-555555555555",
	partitions: [
		{
			path: `/dev/${name}1`,
			number: 1,
			start: 1048576,
			sizeBytes: 500e9,
			fsType: "ext4",
			label: "LABEL-ONE",
			uuid: "66666666-7777-8888-9999-000000000000",
			mountpoints: ["/mnt/private-folder"],
			usedBytes: 100e9,
			use: ["mounted"],
		},
	],
	use: ["mounted"],
	changeable: false,
	lockedReason: "A partition is mounted at /mnt/private-folder",
	...over,
});

const smartFixture = (name: string): DriveReading =>
	readSmart(
		readFileSync(
			new URL(`./__fixtures__/${name}.json`, import.meta.url),
			"utf8",
		),
		0,
		1,
	);

const good = (over: Partial<DriveReading> = {}): DriveReading => ({
	...emptyReading(1, "ok"),
	rotational: false,
	passed: true,
	reallocated: 0,
	pending: 0,
	uncorrectable: 0,
	reportedUncorrectable: null,
	crcErrors: 0,
	temperatureC: 40,
	wearPercent: 10,
	written: { bytes: 10e12, raw: null },
	values: [{ name: "Power cycles", value: "3" }],
	...over,
});

interface Box {
	drives: Drive[];
	answers: Map<string, DriveReading | Error | (() => DriveReading)>;
}

function make(opts: { boxes?: boolean } = {}) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const clock = { now: Date.UTC(2026, 11, 24, 12), mono: 0 };
	const counts = {
		own: { bytes: 0, countedSince: null as number | null },
		rate: { fullDays: 0, bytesPerDay: null as number | null },
		days: [] as DriveDay[],
		disks: [] as Array<(box: string) => void>,
	};
	const driveCounts: DriveCounts = {
		driveDays: () => counts.days,
		ownCount: () => counts.own,
		rate: () => counts.rate,
		onDisks: (listener) => {
			counts.disks.push(listener);
			return () => counts.disks.splice(counts.disks.indexOf(listener), 1);
		},
	};
	const local: Box = { drives: [drive("sda")], answers: new Map() };
	const second: Box = {
		drives: [drive("nvme0n1", { bus: "nvme", sizeBytes: 1e12 })],
		answers: new Map(),
	};
	const calls: Array<{ box: string; op: string; args: unknown }> = [];
	const answer = async (box: string, on: Box, op: string, args: unknown) => {
		calls.push({ box, op, args });
		if (op === "disk.drives") return { drives: on.drives, at: 1 };
		const { driveId } = args as { driveId: string };
		const found = on.drives.find((d) => d.id === driveId);
		if (!found) throw new NeoError("NOT_FOUND", "gone");
		const scripted = on.answers.get(found.path.slice(5)) ?? good();
		if (scripted instanceof Error) throw scripted;
		return typeof scripted === "function" ? scripted() : scripted;
	};
	const link = {
		value: "online" as BoxView["link"],
		update: undefined as BoxView["update"],
		there: true,
		raw: false,
	};
	const listeners: Array<() => void> = [];
	const errors: string[] = [];
	const service = new DriveHealthService({
		db,
		local: {
			call: ((op: string, args: unknown) =>
				answer("local", local, op, args)) as never,
		},
		...(opts.boxes
			? {
					boxes: {
						list: () => [
							{
								id: "local" as const,
								name: "neo-host",
								color: "blue" as const,
								link: "online" as const,
							},
							...(link.there
								? [
										{
											id: "box-0123abcd" as never,
											name: "box-2",
											color: "teal" as const,
											link: link.value,
											update: link.update,
										},
									]
								: []),
						],
						connection: () => ({
							call: (async (
								_name: string,
								input: { op: string; args: unknown },
							) =>
								link.raw
									? { drives: "no" }
									: answer(
											"box-0123abcd",
											second,
											input.op,
											input.args,
										)) as never,
						}),
						onChange: (listener: () => void) => {
							listeners.push(listener);
							return () => listeners.splice(listeners.indexOf(listener), 1);
						},
					},
				}
			: {}),
		counts: driveCounts,
		clock: () => clock.now,
		monotonic: () => clock.mono,
		zone: () => "UTC",
		serverName: () => "neo-host",
		onError: (what, error) => errors.push(`${what}: ${String(error)}`),
	});
	cleanup.push(() => service.stop());
	const key = (name: string, box = "local") =>
		driveKey(box, `Example-${SERIAL}-${name}`);
	const view = (name = "sda") => {
		const found = service.list().drives.find((d) => d.device === name);
		if (!found) throw new Error(`no view of ${name}`);
		return DriveHealthView.parse(found);
	};
	const refresh = () => service.refresh("local", "all");
	const healthCalls = () => calls.filter((c) => c.op === "drive.health");
	return {
		db,
		clock,
		counts,
		local,
		second,
		calls,
		healthCalls,
		link,
		listeners,
		errors,
		service,
		key,
		view,
		refresh,
	};
}

describe("a drive on the page", () => {
	test("the old SSD: 11.6 TB written and 6 % worn, and about 2 ½ years left at 200 GB a day", async () => {
		const t = make();
		t.local.answers.set("sda", smartFixture("sata-ssd-old"));
		t.counts.rate = { fullDays: 30, bytesPerDay: 200e9 };
		t.counts.own = { bytes: 772e9, countedSince: t.clock.now - 3 * DAY };
		await t.refresh();
		const view = t.view();
		expect(view).toMatchObject({
			box: "local",
			key: t.key("sda"),
			device: "sda",
			title: "SATA SSD 512 GB",
			health: "healthy",
			state: "ok",
			totalBytes: 346_260 * MIB32,
			checkedAt: t.clock.now,
			readAt: t.clock.now,
			estimate: { kind: "wear" },
		});
		expect(view.facts?.wearPercent).toBe(6);
		expect((view.totalBytes ?? 0) / 1e12).toBeCloseTo(11.6, 1);
		expect(view.estimate.days).toBeGreaterThan(850);
		expect(view.estimate.days).toBeLessThan(950);
		expect(t.service.attention()).toEqual([]);
		expect(t.errors).toEqual([]);
	});

	test("the helper gets the id of its own list, and no serial number, mount point, label or UUID leaves", async () => {
		const t = make();
		t.local.answers.set("sda", good({ reallocated: 4 }));
		await t.refresh();
		expect(t.healthCalls()).toEqual([
			{
				box: "local",
				op: "drive.health",
				args: { driveId: `Example-${SERIAL}-sda` },
			},
		]);
		const list = DriveHealthList.parse(t.service.list());
		const out = JSON.stringify([
			list,
			DriveValues.parse(t.service.values("local", t.key("sda"))),
			t.service.attention(),
		]);
		expect(out).not.toMatch(
			/SERIAL|private-folder|LABEL-ONE|66666666|11111111|Example/,
		);
		expect(list.drives[0]).toMatchObject({
			lockedReason: "A partition is mounted",
			parts: [{ name: "sda1", fsType: "ext4", usedBytes: 100e9 }],
			unused: false,
		});
	});

	test("a total below what neod counted itself is not the drive's total", async () => {
		const t = make();
		t.local.answers.set("sda", good({ written: { bytes: 0, raw: null } }));
		t.counts.own = { bytes: 125e9, countedSince: 1 };
		await t.refresh();
		expect(t.view()).toMatchObject({ totalBytes: null, ownBytes: 125e9 });
		t.counts.own = { bytes: 0, countedSince: null };
		await t.refresh();
		expect(t.view().totalBytes).toBe(0);
	});

	test("a drive that was new when neod came keeps its total while neod counts on", async () => {
		const t = make();
		t.counts.rate = { fullDays: 30, bytesPerDay: 200e9 };
		// 20 GB were written before neod counted
		t.local.answers.set(
			"sda",
			good({ written: { bytes: 5e12, raw: null }, wearPercent: 3 }),
		);
		t.counts.own = { bytes: 4.98e12, countedSince: 1 };
		await t.refresh();
		// hours later, before the next reading: neod's count of now is past the total of then
		t.counts.own = { bytes: 5.03e12, countedSince: 1 };
		expect(t.view()).toMatchObject({
			totalBytes: 5e12,
			estimate: { kind: "wear" },
		});
		t.service.setRating("local", t.key("sda"), 300);
		expect(t.view().totalBytes).toBe(5e12);
		// and also when a reading fails or the drive sleeps
		t.local.answers.set("sda", emptyReading(1, "asleep"));
		await t.refresh();
		expect(t.view().totalBytes).toBe(5e12);
	});

	test("one stored row that cannot be shown does not take the others off the page", async () => {
		const t = make({ boxes: true });
		t.local.drives.push(drive("sdb"));
		await t.service.refreshAll();
		t.db
			.update(diskDrive)
			.set({ readAt: -1, ratingTb: -5 })
			.where(eq(diskDrive.drive, t.key("sda")))
			.run();
		const list = DriveHealthList.parse(t.service.list());
		expect(list.drives.map((d) => [d.device, d.health])).toEqual([
			["sda", "nodata"],
			["sdb", "healthy"],
			["nvme0n1", "healthy"],
		]);
		expect(list.drives[0]?.text).toBe(
			"neod cannot show the health of this drive.",
		);
		expect(AttentionItem.array().parse(t.service.attention())).toEqual([]);
		// also a number neod's own count cannot hold, and a box that is away
		t.counts.own = { bytes: 1e17, countedSince: 1 };
		t.link.value = "offline";
		expect(() => DriveHealthList.parse(t.service.list())).not.toThrow();
	});

	test("a cable warning does not end while the drive is not read", async () => {
		const t = make();
		await t.refresh();
		t.clock.now += DAY;
		t.local.answers.set("sda", good({ crcErrors: 5 }));
		await t.refresh();
		expect(t.view().health).toBe("warning");
		t.clock.now += 10 * DAY;
		t.local.answers.set("sda", emptyReading(1, "asleep"));
		await t.refresh();
		expect(t.view().health).toBe("warning");
		expect(t.service.attention()).toHaveLength(1);
	});

	test("the unit of a raw counter comes from neod's own count, and is kept", async () => {
		const t = make();
		const raw = { now: 1_000 };
		t.local.answers.set("sda", () =>
			good({ written: { bytes: null, raw: raw.now } }),
		);
		t.counts.own = { bytes: 1e9, countedSince: 1 };
		await t.refresh();
		expect(t.view().totalBytes).toBeNull();
		raw.now += 1_500;
		t.counts.own = { bytes: 1e9 + 1_500 * MIB32, countedSince: 1 };
		await t.refresh();
		expect(t.view().totalBytes).toBe(2_500 * MIB32);
		// a later count that would give another unit changes nothing
		raw.now += 1_000;
		t.counts.own = { bytes: 60e9 + 1_500 * MIB32, countedSince: 1 };
		await t.refresh();
		expect(t.view().totalBytes).toBe(3_500 * MIB32);
	});

	test("asleep keeps the last reading; a failing drive stays failing while it does not answer", async () => {
		const t = make();
		await t.refresh();
		const readAt = t.clock.now;
		t.clock.now += DAY;
		t.local.answers.set("sda", emptyReading(1, "asleep"));
		await t.refresh();
		expect(t.view()).toMatchObject({
			health: "asleep",
			state: "asleep",
			readAt,
			checkedAt: t.clock.now,
			facts: { wearPercent: 10 },
		});
		t.local.answers.set("sda", good({ failedNow: true }));
		await t.refresh();
		t.local.answers.set("sda", emptyReading(1, "failed", "timeout"));
		await t.refresh();
		expect(t.view()).toMatchObject({ health: "failing", state: "failed" });
		t.local.answers.set("sda", emptyReading(1, "asleep"));
		await t.refresh();
		expect(t.view().health).toBe("failing");
		expect(t.service.attention()).toHaveLength(1);
	});

	test("without a reading it says why, and a helper that fails is not thrown at the page", async () => {
		const t = make();
		t.local.answers.set("sda", emptyReading(1, "unsupported", "virtual"));
		await t.refresh();
		expect(t.view()).toMatchObject({
			health: "nodata",
			text: "This is a virtual disk. It has no health data.",
			facts: null,
			estimate: { kind: "no-health" },
		});
		t.local.answers.set("sda", new NeoError("UNAVAILABLE", "no helper"));
		await t.refresh();
		expect(t.view()).toMatchObject({
			health: "nodata",
			state: "failed",
			reason: "error",
		});
		expect(t.errors).toHaveLength(1);
		// somebody else is reading it: nothing changes
		t.local.answers.set("sda", new NeoError("CONFLICT", "busy"));
		t.clock.now += 1000;
		await t.refresh();
		expect(t.view().checkedAt).toBe(t.clock.now - 1000);
	});

	test("the tool is missing: on this box and on box-2", async () => {
		const t = make({ boxes: true });
		t.local.answers.set("sda", emptyReading(1, "no-tool"));
		t.second.answers.set("nvme0n1", emptyReading(1, "no-tool"));
		await t.service.refreshAll();
		expect(t.view("sda").text).toBe(
			"The tool that reads drive health is not installed. Run the neod installer again.",
		);
		expect(t.view("nvme0n1").text).toBe(
			"The tool that reads drive health is not installed on box-2.",
		);
		expect(t.service.list().boxes.map((b) => b.noTool)).toEqual([true, true]);
	});

	test("a drive that is pulled is gone from the page and Home, and keeps its rating when it is back", async () => {
		const t = make();
		t.local.answers.set("sda", good({ failedNow: true }));
		await t.refresh();
		t.service.setRating("local", t.key("sda"), 300);
		const [pulled] = t.local.drives.splice(0, 1);
		await t.refresh();
		expect(t.service.list().drives).toEqual([]);
		expect(t.service.attention()).toEqual([]);
		expect(() => t.service.values("local", t.key("sda"))).toThrow("not there");
		t.local.drives.push(pulled as Drive);
		await t.refresh();
		expect(t.view().ratingTb).toBe(300);
		expect(t.service.attention()).toHaveLength(1);
	});
});

describe("warnings", () => {
	test("one item per drive: failing before warning before a short life", async () => {
		const t = make();
		t.counts.rate = { fullDays: 30, bytesPerDay: 200e9 };
		// 71 % used after 10 TB: about 20 days at 200 GB a day
		const worn = good({ wearPercent: 71 });
		t.local.answers.set("sda", worn);
		await t.refresh();
		const items = () => AttentionItem.array().parse(t.service.attention());
		expect(items()).toEqual([
			{
				id: `drive-short-life:local:${t.key("sda")}`,
				level: "warn",
				title: "SATA SSD 512 GB (neo-host) lasts less than a year",
				detail: "About 3 weeks at the rate of the last 30 days.",
				href: `/disk/drives/local/${t.key("sda")}`,
			},
		]);
		expect(t.view()).toMatchObject({
			health: "warning",
			shortLife: true,
			text: "At this rate this drive lasts less than a year. Keep your backups current and plan a new drive.",
		});
		t.local.answers.set("sda", { ...worn, reallocated: 2 });
		await t.refresh();
		expect(items().map((i) => i.id)).toEqual([
			`drive-warning:local:${t.key("sda")}`,
		]);
		expect(items()[0]?.detail).toBe(t.view().text);
		t.local.answers.set("sda", { ...worn, reallocated: 2, failedNow: true });
		await t.refresh();
		expect(items()).toMatchObject([
			{
				id: `drive-failing:local:${t.key("sda")}`,
				level: "error",
				title: "SATA SSD 512 GB (neo-host) is failing",
				detail: "Copy what you need off it now and replace it.",
			},
		]);
		// a reading without it takes the item away
		t.local.answers.set("sda", good({ wearPercent: 1 }));
		await t.refresh();
		expect(items()).toEqual([]);
	});

	test("a short life starts below 365 days and ends above 400", async () => {
		const t = make();
		// 50 % after 10 TB: 10 TB are left
		t.local.answers.set("sda", good({ wearPercent: 50 }));
		await t.refresh();
		const shortAt = (days: number) => {
			t.counts.rate = { fullDays: 30, bytesPerDay: 10e12 / days };
			return t.view().shortLife;
		};
		expect(shortAt(366)).toBe(false);
		expect(shortAt(364)).toBe(true);
		expect(shortAt(399)).toBe(true);
		expect(t.service.attention()).toHaveLength(1);
		expect(shortAt(401)).toBe(false);
		expect(shortAt(399)).toBe(false);
		// too few days counted says nothing; nothing written takes it down
		expect(shortAt(100)).toBe(true);
		t.counts.rate = { fullDays: 3, bytesPerDay: 1e9 };
		expect(t.view().shortLife).toBe(true);
		t.counts.rate = { fullDays: 30, bytesPerDay: 0 };
		expect(t.view().shortLife).toBe(false);
		expect(
			shortLifeAfter(false, {
				kind: "rating",
				days: 365,
				basis: "",
				ask: false,
			}),
		).toBe(false);
	});

	test("a drive past the rating is warned about without a time", async () => {
		const t = make();
		t.counts.rate = { fullDays: 30, bytesPerDay: 1e9 };
		const written = { bytes: 10e12, raw: null };
		t.local.answers.set("sda", good({ wearPercent: null, written }));
		await t.refresh();
		t.service.setRating("local", t.key("sda"), 11);
		expect(t.view().shortLife).toBe(false);
		t.local.answers.set(
			"sda",
			good({ wearPercent: null, written: { bytes: 12e12, raw: null } }),
		);
		await t.refresh();
		expect(t.view()).toMatchObject({
			health: "warning",
			shortLife: true,
			text: "This drive is past the maker's figure. Keep your backups current and plan a new drive.",
			estimate: { kind: "past", days: null },
		});
		expect(t.service.attention()).toMatchObject([
			{
				title: "SATA SSD 512 GB (neo-host) is past the maker's figure",
				detail: t.view().estimate.basis,
			},
		]);
	});

	test("a temperature warns after two readings in a row", async () => {
		const t = make();
		t.local.answers.set("sda", good({ temperatureC: 75 }));
		await t.refresh();
		expect(t.view().health).toBe("healthy");
		await t.refresh();
		expect(t.view()).toMatchObject({ health: "warning" });
		t.local.answers.set("sda", good({ temperatureC: 40 }));
		await t.refresh();
		expect(t.view().health).toBe("healthy");
	});

	test("bad sectors and cable errors are compared with a week ago", async () => {
		const t = make();
		const errors = async (crcErrors: number, reallocated: number) => {
			t.local.answers.set("sda", good({ crcErrors, reallocated }));
			await t.refresh();
			return t.view().text;
		};
		expect(await errors(2, 1)).not.toContain("cable");
		t.clock.now += 8 * DAY;
		expect(await errors(2, 6)).toContain("(5 more than a week ago)");
		expect(await errors(3, 6)).toContain("cable or connection");
		const rows = t.db
			.select()
			.from(diskDriveDay)
			.where(eq(diskDriveDay.drive, t.key("sda")))
			.orderBy(diskDriveDay.day)
			.all();
		expect(rows).toMatchObject([
			{ day: "2026-12-24", badSectors: 1, crcErrors: 2, coveredMs: 0 },
			{ day: "2027-01-01", badSectors: 6, crcErrors: 3, coveredMs: 0 },
		]);
		// a week later the new count is the old one
		t.clock.now += 8 * DAY;
		expect(await errors(3, 6)).not.toMatch(/cable|more than/);
	});

	test("a day's row keeps what the counting wrote", async () => {
		const t = make();
		t.db
			.insert(diskDriveDay)
			.values({
				box: "local",
				drive: t.key("sda"),
				day: "2026-12-24",
				writeBytes: 5,
				coveredMs: 1000,
			})
			.run();
		t.db
			.insert(diskDrive)
			.values({
				box: "local",
				drive: t.key("sda"),
				driveId: "x",
				ownBytes: 77,
				countedSince: 3,
				seenAt: 1,
			})
			.run();
		await t.refresh();
		expect(t.db.select().from(diskDriveDay).all()).toMatchObject([
			{ writeBytes: 5, coveredMs: 1000, badSectors: 0 },
		]);
		expect(
			t.db
				.select()
				.from(diskDrive)
				.where(and(eq(diskDrive.box, "local")))
				.get(),
		).toMatchObject({
			ownBytes: 77,
			countedSince: 3,
			driveId: `Example-${SERIAL}-sda`,
		});
	});
});

describe("the rating", () => {
	test("a corrected rating takes its warning away, also before a time can be given", async () => {
		const t = make();
		t.local.answers.set(
			"sda",
			good({ wearPercent: null, written: { bytes: 10e12, raw: null } }),
		);
		t.counts.rate = { fullDays: 30, bytesPerDay: 1e9 };
		await t.refresh();
		const key = t.key("sda");
		t.service.setRating("local", key, 11);
		t.local.answers.set(
			"sda",
			good({ wearPercent: null, written: { bytes: 12e12, raw: null } }),
		);
		await t.refresh();
		expect(t.view()).toMatchObject({ shortLife: true, health: "warning" });
		// too few days for a number: nothing but the typed rating had raised the warning
		t.counts.rate = { fullDays: 3, bytesPerDay: 1e9 };
		expect(t.service.setRating("local", key, 600)).toMatchObject({
			shortLife: false,
			health: "healthy",
			estimate: { kind: "not-yet" },
		});
		expect(t.service.attention()).toEqual([]);
	});

	test("another rating leaves a warning that the drive's wear raised, also before a time can be given", async () => {
		const t = make();
		t.local.answers.set("sda", good({ wearPercent: null }));
		t.counts.rate = { fullDays: 30, bytesPerDay: 10e9 };
		await t.refresh();
		const key = t.key("sda");
		t.service.setRating("local", key, 600);
		// the drive now says its wear, and at this rate it lasts less than a year
		t.counts.rate = { fullDays: 30, bytesPerDay: 900e9 };
		t.local.answers.set("sda", good({ wearPercent: 90 }));
		await t.refresh();
		expect(t.view()).toMatchObject({ shortLife: true, health: "warning" });
		t.counts.rate = { fullDays: 3, bytesPerDay: 900e9 };
		for (const rating of [700, null])
			expect(t.service.setRating("local", key, rating)).toMatchObject({
				ratingTb: rating,
				shortLife: true,
				health: "warning",
				estimate: { kind: "not-yet" },
			});
	});

	test("has to be above what is written; empty removes it", async () => {
		const t = make();
		t.local.answers.set("sda", good({ wearPercent: null }));
		t.counts.rate = { fullDays: 30, bytesPerDay: 10e9 };
		await t.refresh();
		const key = t.key("sda");
		expect(t.view().estimate).toMatchObject({ kind: "no-wear", ask: true });
		for (const tooLow of [1, 10])
			expect(() => t.service.setRating("local", key, tooLow)).toThrow(
				"more than what was already written (10 TB)",
			);
		expect(t.service.setRating("local", key, 11)).toMatchObject({
			ratingTb: 11,
			estimate: { kind: "rating", days: 100 },
			shortLife: true,
		});
		expect(t.service.setRating("local", key, null)).toMatchObject({
			ratingTb: null,
			shortLife: false,
		});
		expect(() => t.service.setRating("local", "0000000000000000", 5)).toThrow(
			"not there",
		);
	});
});

describe("Check now", () => {
	test("asks once a minute per drive at most", async () => {
		const t = make();
		t.local.drives.push(drive("sdb"));
		await t.refresh();
		t.calls.length = 0;
		await t.service.check("local", t.key("sda"));
		await expect(t.service.check("local", t.key("sda"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await t.service.check("local", t.key("sdb"));
		t.clock.mono += 60_000;
		await t.service.check("local", t.key("sda"));
		expect(t.healthCalls().map((c) => c.args)).toEqual(
			["sda", "sdb", "sda"].map((n) => ({
				driveId: `Example-${SERIAL}-${n}`,
			})),
		);
		await expect(
			t.service.check("local", "0000000000000000"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a USB drive that did not answer twice is left alone until the drives change", async () => {
		const t = make();
		t.local.drives = [drive("sdb", { bus: "usb", removable: true })];
		t.local.answers.set("sdb", emptyReading(1, "failed", "timeout"));
		await t.refresh();
		expect(t.view("sdb")).toMatchObject({ reason: "timeout" });
		await t.refresh();
		expect(t.view("sdb")).toMatchObject({
			state: "unsupported",
			reason: "usb-adapter",
			health: "nodata",
		});
		await t.refresh();
		await expect(t.service.check("local", t.key("sdb"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(t.healthCalls()).toHaveLength(2);
		t.service.start();
		t.local.answers.set("sdb", good());
		t.counts.disks[0]?.("local");
		await t.service.refresh("local", "new");
		// before the first round nothing is asked
		expect(t.healthCalls()).toHaveLength(3);
		expect(t.view("sdb").state).toBe("ok");
	});
});

describe("when the drives are asked", () => {
	test("3 minutes after the start, every 6 hours, and a new drive", async () => {
		vi.useFakeTimers();
		const t = make();
		t.service.start();
		t.counts.disks[0]?.("local");
		await vi.advanceTimersByTimeAsync(3 * 60_000 - 1);
		expect(t.calls).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(t.healthCalls()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(6 * 3_600_000);
		expect(t.healthCalls()).toHaveLength(2);
		t.local.drives.push(drive("sdb"));
		t.counts.disks[0]?.("local");
		await vi.advanceTimersByTimeAsync(0);
		expect(t.healthCalls()).toHaveLength(3);
		expect(t.healthCalls()[2]?.args).toEqual({
			driveId: `Example-${SERIAL}-sdb`,
		});
		t.service.stop();
		expect(t.counts.disks).toEqual([]);
		await vi.advanceTimersByTimeAsync(24 * 3_600_000);
		expect(t.healthCalls()).toHaveLength(3);
	});

	test("one drive of a box at a time", async () => {
		const t = make();
		t.local.drives.push(drive("sdb"));
		let open = 0;
		let most = 0;
		const slow = () => {
			open += 1;
			most = Math.max(most, open);
			return new Promise<DriveReading>((resolve) =>
				setTimeout(() => {
					open -= 1;
					resolve(good());
				}, 5),
			);
		};
		t.local.answers.set("sda", slow as never);
		t.local.answers.set("sdb", slow as never);
		await t.refresh();
		t.clock.mono += 60_000;
		await Promise.all([
			t.service.check("local", t.key("sda")),
			t.service.check("local", t.key("sdb")),
		]);
		expect(most).toBe(1);
		expect(t.healthCalls()).toHaveLength(4);
	});
});

describe("box-2", () => {
	test("is asked when it connects, and keeps its values and items while it is away", async () => {
		const t = make({ boxes: true });
		t.second.answers.set("nvme0n1", good({ failedNow: true }));
		t.service.start();
		await t.service.refresh("box-0123abcd", "new");
		expect(t.healthCalls().map((c) => c.box)).toEqual(["box-0123abcd"]);
		const read = t.clock.now;
		expect(t.service.list().boxes).toEqual([
			{
				box: "local",
				name: "neo-host",
				color: "blue",
				away: null,
				noTool: false,
			},
			{
				box: "box-0123abcd",
				name: "box-2",
				color: "teal",
				away: null,
				noTool: false,
			},
		]);

		t.link.value = "offline";
		for (const listener of t.listeners) listener();
		t.clock.now += DAY;
		const away = DriveHealthList.parse(t.service.list());
		expect(away.boxes[1]).toEqual({
			box: "box-0123abcd",
			name: "box-2",
			color: "teal",
			away: { why: "offline", lastAt: read },
			noTool: false,
		});
		expect(away.drives.at(-1)).toMatchObject({
			box: "box-0123abcd",
			health: "failing",
			readAt: read,
		});
		expect(t.service.attention()).toMatchObject([
			{ title: "NVMe SSD 1 TB (box-2) is failing, when last read" },
		]);
		await expect(
			t.service.check("box-0123abcd", t.key("nvme0n1", "box-0123abcd")),
		).rejects.toThrow("box-2 is offline");

		t.link.value = "mismatch";
		expect(t.service.list().boxes[1]?.away?.why).toBe("updating");
		t.link.update = { step: "failed", message: "The installer failed" };
		expect(t.service.list().boxes[1]?.away?.why).toBe("old");
		await expect(
			t.service.check("box-0123abcd", t.key("nvme0n1", "box-0123abcd")),
		).rejects.toThrow(/box-2 .*could not be updated/);

		t.link.value = "online";
		for (const listener of t.listeners) listener();
		await t.service.refresh("box-0123abcd", "new");
		expect(t.healthCalls()).toHaveLength(2);

		t.link.there = false;
		expect(t.service.list().drives.filter((d) => d.box !== "local")).toEqual(
			[],
		);
		expect(t.service.attention()).toEqual([]);
	});

	test("Check now says when the box did not answer", async () => {
		const t = make({ boxes: true });
		await t.service.refresh("box-0123abcd", "all");
		t.second.answers.set(
			"nvme0n1",
			new NeoError("UNAVAILABLE", "the link dropped"),
		);
		await expect(
			t.service.check("box-0123abcd", t.key("nvme0n1", "box-0123abcd")),
		).rejects.toThrow("box-2 did not answer. Try again in a minute");
		expect(t.view("nvme0n1")).toMatchObject({ health: "healthy", state: "ok" });
	});

	test("Check now does not say a box did not answer when its answer could not be read", async () => {
		const t = make({ boxes: true });
		await t.service.refresh("box-0123abcd", "all");
		t.link.raw = true;
		await expect(
			t.service.check("box-0123abcd", t.key("nvme0n1", "box-0123abcd")),
		).rejects.toThrow("box-2 gave an answer neod cannot read");
	});

	test("Check now passes on what the box said when it did answer", async () => {
		const t = make({ boxes: true });
		await t.service.refresh("box-0123abcd", "all");
		t.second.answers.set(
			"nvme0n1",
			new NeoError("NOT_FOUND", "That drive is not there any more."),
		);
		await expect(
			t.service.check("box-0123abcd", t.key("nvme0n1", "box-0123abcd")),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "That drive is not there any more.",
		});
	});

	test("a box that got the tool is asked again when it reconnects", async () => {
		const t = make({ boxes: true });
		t.second.answers.set("nvme0n1", emptyReading(1, "no-tool"));
		t.service.start();
		await t.service.refresh("box-0123abcd", "new");
		t.second.answers.set("nvme0n1", good());
		t.clock.now += 60_000;
		t.link.value = "offline";
		for (const listener of t.listeners) listener();
		t.link.value = "online";
		for (const listener of t.listeners) listener();
		await t.service.refresh("box-0123abcd", "new");
		expect(t.view("nvme0n1")).toMatchObject({
			state: "ok",
			health: "healthy",
		});
	});

	test("a link that goes up and down does not ask a drive again within the hour", async () => {
		const t = make({ boxes: true });
		t.service.start();
		const asked = () =>
			t.healthCalls().filter((c) => c.box === "box-0123abcd").length;
		const reconnect = async () => {
			t.link.value = "offline";
			for (const listener of t.listeners) listener();
			t.link.value = "online";
			for (const listener of t.listeners) listener();
			await t.service.refresh("box-0123abcd", "new");
		};
		await t.service.refresh("box-0123abcd", "new");
		expect(asked()).toBe(1);
		t.clock.now += 59 * 60_000;
		await reconnect();
		expect(asked()).toBe(1);
		t.clock.now += 2 * 60_000;
		await reconnect();
		expect(asked()).toBe(2);
	});

	test("a box that does not answer a drive leaves what is known of it", async () => {
		const t = make({ boxes: true });
		await t.service.refresh("box-0123abcd", "all");
		t.second.answers.set(
			"nvme0n1",
			new NeoError("UNAVAILABLE", "box-2 is offline"),
		);
		t.clock.now += DAY;
		await t.service.refresh("box-0123abcd", "all");
		expect(t.view("nvme0n1")).toMatchObject({
			health: "healthy",
			state: "ok",
			readAt: t.clock.now - DAY,
		});
		expect(t.errors).toHaveLength(1);
	});

	test("an answer that is not of the shape is not taken", async () => {
		const t = make({ boxes: true });
		t.link.raw = true;
		await t.service.refresh("box-0123abcd", "all");
		expect(t.service.list().drives).toEqual([]);
		expect(t.errors).toEqual([expect.stringContaining("cannot read")]);
	});
});

test("a failed query does not take the drive id, with its serial number, to the log", async () => {
	const t = make();
	t.db.$client.exec(
		"CREATE TRIGGER refuse BEFORE INSERT ON disk_drive BEGIN SELECT RAISE(ABORT, 'refused'); END",
	);
	await t.refresh();
	expect(t.errors).toEqual(["the drive health: SqliteError: refused"]);
	expect(t.errors.join()).not.toContain("SERIAL");
});

test("a drive's title says its kind and size", () => {
	expect(driveTitleOf("nvme", null, 1_024_209_543_168)).toBe("NVMe SSD 1 TB");
	expect(driveTitleOf("usb", true, 2e12)).toBe("USB disk 2 TB");
	expect(driveTitleOf("sata", false, 512e9)).toBe("SATA SSD 512 GB");
	expect(driveTitleOf("other", null, 8e12)).toBe("Disk 8 TB");
	expect(driveTitleOf("other", false, 1e12)).toBe("SSD 1 TB");
	expect(driveTitleOf("mmc", null, 32e9)).toBe("SD card 32 GB");
});
