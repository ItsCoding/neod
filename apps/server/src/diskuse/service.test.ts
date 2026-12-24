import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiskCounters, DriveList } from "@neo/shared";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	diskAppDay,
	diskCountState,
	diskDrive,
	diskDriveDay,
	diskProgramDay,
} from "../db/schema.js";
import { driveKey } from "./contract.js";
import { type BoxSource, DiskUseService, FLUSH_EVERY_MS } from "./service.js";
import { DiskUseStore } from "./store.js";

// The counting over time: neod restarting, a box restarting or away, a busy database, a new day, what is pruned and removed, and
// what it writes.

const ZONE = "Europe/Berlin";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// 12:00 local on 2026-12-20
const START = Date.UTC(2026, 11, 20, 11);
const BOX = "box-0000000a";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const run of cleanup.splice(0).reverse()) run();
});

const id = (hex: string) => hex.repeat(64);

/** One pretend box: counters that only grow as `write` says. */
class Pretend {
	boot = "boot-1";
	up = HOUR;
	disks = new Map<string, { seq: number; read: number; write: number }>([
		["sda", { seq: 1, read: 0, write: 0 }],
	]);
	groups = new Map<string, { id: number; read: number; write: number }>();
	names: { id: string; name: string; project: string | null }[] = [];
	drivesFail = false;
	countersFail = false;
	containersFail = false;
	asked = { drives: 0, containers: 0 };

	/** `bytes` written by a cgroup (and its slice) to the drive. */
	write(path: string, bytes: number, disk = "sda"): void {
		const slice = path.includes("/") ? [path.split("/")[0] as string] : [];
		for (const at of [path, ...slice]) {
			const group = this.groups.get(at) ?? { id: 7, read: 0, write: 0 };
			group.write += bytes;
			this.groups.set(at, group);
		}
		this.direct(bytes, disk);
	}

	/** Bytes on a drive that no cgroup has. */
	direct(bytes: number, disk = "sda"): void {
		const found = this.disks.get(disk);
		if (found) found.write += bytes;
	}

	reboot(): void {
		this.boot = `${this.boot}x`;
		this.up = MIN;
		for (const d of this.disks.values()) d.read = d.write = 0;
		this.groups.clear();
	}

	counters(): DiskCounters {
		return {
			bootId: this.boot,
			uptimeMs: this.up,
			disks: [...this.disks].map(([name, d]) => ({
				name,
				seq: d.seq,
				sizeBytes: 1e12,
				readBytes: d.read,
				writeBytes: d.write,
			})),
			groups: [...this.groups].map(([path, g]) => ({
				path,
				id: g.id,
				io: [
					{
						dev: "sda",
						layer: "disk" as const,
						readBytes: g.read,
						writeBytes: g.write,
					},
				],
			})),
			truncated: false,
		};
	}

	drives(): DriveList {
		return {
			at: 1,
			drives: [...this.disks.keys()].map((name) => ({
				id: `ata-${name}`,
				path: `/dev/${name}`,
				model: null,
				vendor: null,
				serial: null,
				bus: "sata" as const,
				sizeBytes: 1e12,
				removable: false,
				readOnly: false,
				table: null,
				partitions: [],
				use: [],
				changeable: false,
				lockedReason: null,
			})),
		};
	}

	source(): BoxSource {
		return {
			counters: async () => {
				if (this.countersFail) throw new Error("away");
				return this.counters();
			},
			drives: async () => {
				this.asked.drives += 1;
				if (this.drivesFail) throw new Error("no helper");
				return this.drives();
			},
			containers: async () => {
				this.asked.containers += 1;
				if (this.containersFail) throw new Error("Docker is not ready");
				return this.names;
			},
		};
	}
}

/** A server's clock and database, and the boxes it counts. */
function rig(file = ":memory:") {
	const db: Db = openDb(file);
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const time = { wall: START, mono: 0 };
	const boxes = new Map<string, Pretend>([["local", new Pretend()]]);
	const online = new Set<string>(["local"]);
	const errors: string[] = [];
	const logs: string[] = [];
	const local = boxes.get("local") as Pretend;
	const make = () =>
		new DiskUseService({
			db,
			zone: ZONE,
			clock: () => time.wall,
			monotonic: () => time.mono,
			source: (box) => (boxes.get(box) as Pretend).source(),
			boxes: () =>
				[...boxes.keys()].map((box) => ({
					id: box,
					online: online.has(box),
				})),
			log: (line) => logs.push(line),
			onError: (what) => errors.push(what),
		});
	/** Time passes on this server and on every box. */
	const pass = (ms: number) => {
		time.wall += ms;
		time.mono += ms;
		for (const box of boxes.values()) box.up += ms;
	};
	return { db, time, boxes, online, local, errors, logs, make, pass };
}

const written = (service: DiskUseService, box = "local", days = 30) =>
	Object.fromEntries(
		service
			.appRows(box, days)
			.map((r) => [
				`${r.kind}:${r.app}${r.part ? `/${r.part}` : ""}`,
				r.writtenBytes,
			]),
	);

const driveDays = (service: DiskUseService, box = "local", days = 3) =>
	service
		.driveDays(box, driveKey(box, "ata-sda"), days)
		.map((d) => d.writtenBytes);

const SERVICE = "system.slice/nginx.service";

describe("DiskUseService", () => {
	test("counts apps, the rest and the drive; what is not written yet is in every answer", async () => {
		const { db, local, make, pass } = rig();
		const service = make();
		local.write(SERVICE, 500);
		await service.look("local");
		local.write(SERVICE, 100);
		local.direct(30);
		pass(MIN);
		await service.look("local");
		expect(written(service)).toEqual({
			"program:nginx": 100,
			"system:": 30,
		});
		// only the first look is in the database
		expect(db.select().from(diskAppDay).all()).toEqual([]);
		expect(db.select().from(diskCountState).all()).toHaveLength(1);
		expect(driveDays(service)).toEqual([null, null, 130]);
		const key = driveKey("local", "ata-sda");
		expect(service.ownCount("local", key)).toEqual({
			bytes: 130,
			countedSince: START,
		});
		service.flush();
		expect(written(service)).toEqual({
			"program:nginx": 100,
			"system:": 30,
		});
		expect(service.ownCount("local", key).bytes).toBe(130);
		expect(db.select().from(diskDrive).get()).toMatchObject({
			driveId: "ata-sda",
			ownBytes: 130,
			countedSince: START,
		});
		expect(service.counted("local")).toEqual({
			since: START,
			lastAt: START + MIN,
			firstDayOnly: true,
		});
	});

	test("flushes every ten minutes, and at the stop", async () => {
		const { db, local, make, pass } = rig();
		const service = make();
		const rows = () => db.select().from(diskAppDay).get()?.writeBytes ?? 0;
		await service.look("local");
		for (let minute = 1; minute <= 9; minute += 1) {
			local.write(SERVICE, 10);
			pass(MIN);
			await service.look("local");
		}
		/** The timer's tick, and the look it starts. */
		const tick = async () => {
			service.tick();
			await new Promise((resolve) => setImmediate(resolve));
		};
		await tick();
		expect(rows()).toBe(0);
		pass(MIN);
		await tick();
		expect(rows()).toBe(90);
		local.write(SERVICE, 5);
		pass(MIN);
		await service.look("local");
		service.stop();
		expect(rows()).toBe(95);
	});

	test("neod restarted: the pause is in the next look, also after a stop that wrote nothing", async () => {
		const { local, make, pass } = rig();
		const before = make();
		await before.look("local");
		local.write(SERVICE, 100);
		pass(MIN);
		await before.look("local");
		before.flush();
		// counted and not written: the process dies here
		local.write(SERVICE, 20);
		pass(MIN);
		await before.look("local");
		local.write(SERVICE, 3);
		pass(HOUR);
		const after = make();
		await after.look("local");
		expect(written(after)).toEqual({ "program:nginx": 123 });
		expect(driveDays(after)).toEqual([null, null, 123]);
	});

	test("the server restarted two days later: the days between are covered and nothing is counted twice", async () => {
		const { local, make, pass } = rig();
		const before = make();
		await before.look("local");
		local.write(SERVICE, 100);
		pass(MIN);
		await before.look("local");
		before.stop();
		pass(2 * DAY);
		local.reboot();
		local.write(SERVICE, 40);
		const after = make();
		await after.look("local");
		expect(written(after)).toEqual({ "program:nginx": 140 });
		expect(driveDays(after)).toEqual([100, 0, 40]);
		const key = driveKey("local", "ata-sda");
		// the 20th from 12:00 on is not a full day, the 21st is
		expect(after.rate("local", key, 30)).toEqual({
			fullDays: 1,
			bytesPerDay: 0,
		});
		expect(after.counted("local").firstDayOnly).toBe(false);
	});

	test("a day the box was not reachable is filled when it is back", async () => {
		const { boxes, online, make, pass } = rig();
		const box = new Pretend();
		boxes.set(BOX, box);
		online.add(BOX);
		const service = make();
		await service.look(BOX);
		online.delete(BOX);
		box.write(SERVICE, 4800);
		pass(2 * DAY);
		online.add(BOX);
		await service.look(BOX);
		// 12:00 to 12:00 two days later: a quarter, a half, a quarter
		expect(driveDays(service, BOX)).toEqual([1200, 2400, 1200]);
		expect(written(service, BOX)).toEqual({ "program:nginx": 4800 });
		expect(written(service, BOX, 1)).toEqual({ "program:nginx": 1200 });
		expect(written(service, "local")).toEqual({});
		expect(service.rate(BOX, driveKey(BOX, "ata-sda"), 30)).toEqual({
			fullDays: 1,
			bytesPerDay: 2400,
		});
	});

	test("a new day is written at once", async () => {
		const { db, local, make, pass } = rig();
		const service = make();
		pass(12 * HOUR - 90_000);
		await service.look("local");
		local.write(SERVICE, 10);
		pass(MIN);
		await service.look("local");
		expect(db.select().from(diskAppDay).all()).toEqual([]);
		local.write(SERVICE, 10);
		pass(MIN);
		await service.look("local");
		expect(
			db
				.select()
				.from(diskAppDay)
				.all()
				.map((r) => [r.day, r.writeBytes]),
		).toEqual([
			["2026-12-20", 15],
			["2026-12-21", 5],
		]);
	});

	test("a busy database keeps the sums for the next time", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-diskuse-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "neo.db");
		const { db, local, errors, make, pass } = rig(file);
		const service = make();
		await service.look("local");
		local.write(SERVICE, 100);
		pass(MIN);
		await service.look("local");
		const other = new Database(file);
		other.exec("BEGIN IMMEDIATE");
		service.flush();
		other.exec("COMMIT");
		other.close();
		expect(errors).toEqual([]);
		expect(db.select().from(diskAppDay).all()).toEqual([]);
		expect(written(service)).toEqual({ "program:nginx": 100 });
		local.write(SERVICE, 1);
		pass(MIN);
		await service.look("local");
		service.flush();
		expect(db.select().from(diskAppDay).get()?.writeBytes).toBe(101);
		expect(written(service)).toEqual({ "program:nginx": 101 });
	});

	test("a day has at most 200 app rows: containers beyond them are counted together", async () => {
		const { local, make, pass } = rig();
		const service = make();
		const scopes = Array.from(
			{ length: 230 },
			(_, i) => `system.slice/docker-${i.toString(16).padStart(64, "0")}.scope`,
		);
		local.names = scopes.map((_, i) => ({
			id: i.toString(16).padStart(64, "0"),
			name: `c${i}`,
			project: null,
		}));
		for (const scope of scopes) local.write(scope, 1);
		await service.look("local");
		for (const scope of scopes) local.write(scope, 10);
		pass(MIN);
		await service.look("local");
		service.flush();
		const rows = service.appRows("local", 1);
		expect(rows.length).toBeLessThanOrEqual(200);
		expect(rows.reduce((sum, r) => sum + r.writtenBytes, 0)).toBe(2300);
		expect(written(service)["ended:"]).toBe(330);
		// the ones that have a row keep it, and no other gets one
		for (const scope of scopes) local.write(scope, 10);
		pass(MIN);
		await service.look("local");
		expect(service.appRows("local", 1).length).toBe(rows.length);
	});

	test("Docker is asked for names when a container appears that has none, 30 s apart at most", async () => {
		const { local, make, pass } = rig();
		const service = make();
		await service.look("local");
		expect(local.asked.containers).toBe(0);
		local.names = [{ id: id("a"), name: "web-1", project: "web" }];
		local.write(`system.slice/docker-${id("a")}.scope`, 7);
		local.write(`system.slice/docker-${id("b")}.scope`, 1);
		pass(MIN);
		await service.look("local");
		expect(local.asked.containers).toBe(1);
		expect(written(service)).toEqual({
			"stack:web/web-1": 7,
			"ended:": 1,
		});
		pass(1000);
		await service.look("local");
		expect(local.asked.containers).toBe(1);
		pass(MIN);
		await service.look("local");
		expect(local.asked.containers).toBe(2);
	});

	test("while the drives cannot be listed nothing is consumed; after ten minutes the apps are counted", async () => {
		const { local, errors, make, pass } = rig();
		const service = make();
		await service.look("local");
		local.drivesFail = true;
		local.write(SERVICE, 100);
		pass(MIN);
		await service.look("local");
		expect(written(service)).toEqual({});
		expect(errors).toEqual(["the drives of a box were not listed"]);
		local.drivesFail = false;
		pass(MIN);
		await service.look("local");
		expect(written(service)).toEqual({ "program:nginx": 100 });
		expect(driveDays(service)).toEqual([null, null, 100]);
		// a new drive whose list never comes
		local.disks.set("sdb", { seq: 2, read: 0, write: 0 });
		local.drivesFail = true;
		local.write(SERVICE, 5);
		for (let minute = 0; minute <= 10; minute += 1) {
			pass(MIN);
			await service.look("local");
		}
		expect(written(service)).toEqual({ "program:nginx": 105 });
		expect(driveDays(service)).toEqual([null, null, 105]);
	});

	test("says when the drives are others than at the look before", async () => {
		const { local, make, pass } = rig();
		const service = make();
		const heard: string[] = [];
		const off = service.onDisks((box) => heard.push(box));
		await service.look("local");
		pass(MIN);
		await service.look("local");
		expect(heard).toEqual([]);
		local.disks.set("sdb", { seq: 9, read: 0, write: 0 });
		pass(MIN);
		await service.look("local");
		expect(heard).toEqual(["local"]);
		off();
		local.disks.delete("sdb");
		pass(MIN);
		await service.look("local");
		expect(heard).toEqual(["local"]);
	});

	test("a box that does not answer is told once, and nothing of it is consumed", async () => {
		const { local, errors, make, pass } = rig();
		const service = make();
		await service.look("local");
		local.countersFail = true;
		for (let i = 0; i < 3; i += 1) {
			local.write(SERVICE, 1);
			pass(MIN);
			await service.look("local");
		}
		expect(errors).toEqual(["the disk counters of local were not read"]);
		local.countersFail = false;
		pass(MIN);
		await service.look("local");
		expect(written(service)).toEqual({ "program:nginx": 3 });
	});

	test("old days and drives are pruned", async () => {
		const { db, make, pass } = rig();
		const service = make();
		await service.look("local");
		for (const [day, seenAt] of [
			["2025-12-18", START - 91 * DAY],
			["2025-12-19", START - 89 * DAY],
		] as const) {
			db.insert(diskDriveDay).values({ box: "local", drive: day, day }).run();
			db.insert(diskDrive)
				.values({ box: "local", drive: day, driveId: day, seenAt })
				.run();
		}
		for (const day of ["2026-11-19", "2026-11-20"]) {
			db.insert(diskAppDay)
				.values({
					box: "local",
					day,
					appKind: "program",
					app: "a",
					part: "",
					readBytes: 1,
					writeBytes: 1,
				})
				.run();
			db.insert(diskProgramDay)
				.values({
					day,
					appKind: "program",
					app: "a",
					part: "",
					program: "p",
					readBytes: 1,
					writeBytes: 1,
				})
				.run();
		}
		pass(FLUSH_EVERY_MS);
		service.flush();
		expect(
			db
				.select()
				.from(diskDriveDay)
				.all()
				.map((r) => r.day),
		).toEqual(["2025-12-19"]);
		expect(
			db
				.select()
				.from(diskDrive)
				.all()
				.map((r) => r.drive),
		).toEqual(["2025-12-19"]);
		expect(
			db
				.select()
				.from(diskAppDay)
				.all()
				.map((r) => r.day),
		).toEqual(["2026-11-20"]);
		expect(
			db
				.select()
				.from(diskProgramDay)
				.all()
				.map((r) => r.day),
		).toEqual(["2026-11-20"]);
	});

	test("a clock far ahead after a boot deletes nothing: the first prune waits for a second flush", async () => {
		const { db, time, make, pass } = rig();
		db.insert(diskDriveDay)
			.values({ box: "local", drive: "a", day: "2026-12-01" })
			.run();
		db.insert(diskDrive)
			.values({
				box: "local",
				drive: "a",
				driveId: "a",
				seenAt: START,
				ratingTb: 300,
			})
			.run();
		const kept = () => [
			db.select().from(diskDriveDay).all().length,
			db.select().from(diskDrive).where(eq(diskDrive.drive, "a")).all().length,
		];
		time.wall += 5 * 365 * DAY;
		const service = make();
		await service.look("local");
		expect(kept()).toEqual([1, 1]);
		// the time is set, and two flushes later the pruning goes by it
		time.wall -= 5 * 365 * DAY;
		for (let i = 0; i < 3; i += 1) {
			pass(FLUSH_EVERY_MS);
			service.flush();
		}
		expect(kept()).toEqual([1, 1]);
	});

	test("nor after a restart of neod, where its first flush is already ten minutes in", async () => {
		const { db, time, local, make, pass } = rig();
		const before = make();
		await before.look("local");
		local.write(SERVICE, 1);
		pass(MIN);
		await before.look("local");
		before.stop();
		db.insert(diskDriveDay)
			.values({ box: "local", drive: "a", day: "2026-12-01" })
			.run();
		const kept = () =>
			db.select().from(diskDriveDay).where(eq(diskDriveDay.drive, "a")).all()
				.length;
		time.wall += 5 * 365 * DAY;
		const after = make();
		pass(FLUSH_EVERY_MS);
		after.flush();
		expect(kept()).toBe(1);
		time.wall -= 5 * 365 * DAY;
		for (let i = 0; i < 3; i += 1) {
			pass(FLUSH_EVERY_MS);
			after.flush();
		}
		expect(kept()).toBe(1);
	});

	test("today is left out of the rate, also when it is nearly over", async () => {
		const { local, make, pass } = rig();
		const service = make();
		await service.look("local");
		// 59 hours at 100 an hour, to 23:00 two days later
		local.write(SERVICE, 5900);
		pass(59 * HOUR);
		await service.look("local");
		expect(service.rate("local", driveKey("local", "ata-sda"), 30)).toEqual({
			fullDays: 1,
			bytesPerDay: 2400,
		});
	});

	test("the time a day was covered is never stored as more than the day has", () => {
		const { db } = rig();
		const store = new DiskUseStore(db);
		const sum = {
			box: "local",
			drive: "a",
			day: "2026-12-20",
			read: 0,
			write: 1,
			coveredMs: 2 * DAY,
		};
		const add = () =>
			store.flush({ states: [], apps: [], days: [sum], drives: [] }, () => DAY);
		const covered = () => db.select().from(diskDriveDay).get()?.coveredMs;
		add();
		expect(covered()).toBe(DAY);
		add();
		expect(covered()).toBe(DAY);
	});

	test("sums stop at the largest exact number", async () => {
		const { db, local, make, pass } = rig();
		const max = Number.MAX_SAFE_INTEGER;
		const key = driveKey("local", "ata-sda");
		db.insert(diskDrive)
			.values({
				box: "local",
				drive: key,
				driveId: "ata-sda",
				seenAt: START,
				ownBytes: max - 10,
			})
			.run();
		for (const day of ["2026-12-19", "2026-12-20"])
			db.insert(diskAppDay)
				.values({
					box: "local",
					day,
					appKind: "program",
					app: "nginx",
					part: "",
					readBytes: 0,
					writeBytes: max - 10,
				})
				.run();
		const service = make();
		await service.look("local");
		local.write(SERVICE, 100);
		pass(MIN);
		await service.look("local");
		const safe = () => {
			expect(service.ownCount("local", key).bytes).toBe(max);
			expect(service.appRows("local", 7).map((r) => r.writtenBytes)).toEqual([
				max,
			]);
		};
		safe();
		service.flush();
		safe();
		expect(db.select().from(diskDrive).get()?.ownBytes).toBe(max);
	});

	test("a box with impossible counters is logged once and adds nothing", async () => {
		const { boxes, online, logs, make, pass } = rig();
		const box = new Pretend();
		boxes.set(BOX, box);
		online.add(BOX);
		const service = make();
		await service.look(BOX);
		for (let i = 0; i < 3; i += 1) {
			box.write(SERVICE, 8e15);
			pass(MIN);
			await service.look(BOX);
		}
		expect(written(service, BOX)).toEqual({});
		expect(service.ownCount(BOX, driveKey(BOX, "ata-sda")).bytes).toBe(0);
		expect(logs).toEqual([
			`disk use of ${BOX}: a reading says more was written than can be true; it was not counted`,
		]);
	});

	test("the ids of drives that are gone do not pile up", async () => {
		const { db, local, make, pass } = rig();
		const service = make();
		await service.look("local");
		for (let i = 0; i < 100; i += 1) {
			local.disks.set("sda", { seq: i + 2, read: 0, write: 0 });
			pass(MIN);
			await service.look("local");
		}
		service.flush();
		const state = db.select().from(diskCountState).get()?.state as {
			drives: { ids: Record<string, string> };
		};
		expect(Object.keys(state.drives.ids)).toHaveLength(33);
		expect(state.drives.ids["sda:101"]).toBe("ata-sda");
	});

	test("containers that cannot be named yet are waited for, ten minutes at most", async () => {
		const { local, make, pass } = rig();
		const service = make();
		await service.look("local");
		local.containersFail = true;
		local.write(`system.slice/docker-${id("a")}.scope`, 100);
		pass(MIN);
		await service.look("local");
		expect(written(service)).toEqual({});
		local.containersFail = false;
		local.names = [{ id: id("a"), name: "web-1", project: "web" }];
		pass(MIN);
		await service.look("local");
		expect(written(service)).toEqual({ "stack:web/web-1": 100 });
		local.containersFail = true;
		local.write(`system.slice/docker-${id("b")}.scope`, 5);
		for (let minute = 0; minute <= 10; minute += 1) {
			pass(MIN);
			await service.look("local");
		}
		expect(written(service)).toEqual({
			"stack:web/web-1": 100,
			"ended:": 5,
		});
	});

	test("the rows of a removed box go; this server's stay", async () => {
		const { db, boxes, online, local, make, pass } = rig();
		const box = new Pretend();
		boxes.set(BOX, box);
		online.add(BOX);
		const service = make();
		await service.look("local");
		await service.look(BOX);
		local.write(SERVICE, 1);
		box.write(SERVICE, 2);
		pass(MIN);
		await service.look("local");
		await service.look(BOX);
		service.flush();
		// one more that is not written yet, and a look that is on its way while the box is removed
		box.write(SERVICE, 2);
		pass(MIN);
		await service.look(BOX);
		box.write(SERVICE, 2);
		pass(MIN);
		const running = service.look(BOX);
		boxes.delete(BOX);
		service.boxesChanged();
		await running;
		service.flush();
		for (const table of [diskAppDay, diskDriveDay, diskDrive, diskCountState])
			expect(
				db
					.select()
					.from(table)
					.all()
					.map((r) => r.box),
			).toEqual(["local"]);
		expect(written(service, BOX)).toEqual({});
	});

	test("a day of counting writes less than 40 MB", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-diskuse-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "neo.db");
		const { db, local, make, pass } = rig(file);
		for (const [name, seq] of [
			["sdb", 2],
			["sdc", 3],
			["nvme0n1", 4],
		] as const)
			local.disks.set(name, { seq, read: 0, write: 0 });
		// as many as a busy server has: 30 containers, 40 services
		const paths = [
			...Array.from(
				{ length: 30 },
				(_, i) =>
					`system.slice/docker-${i.toString(16).padStart(64, "0")}.scope`,
			),
			...Array.from({ length: 40 }, (_, i) => `system.slice/s${i}.service`),
		];
		local.names = paths.slice(0, 30).map((_, i) => ({
			id: i.toString(16).padStart(64, "0"),
			name: `stack-${i}-server-1`,
			project: `stack-${i}`,
		}));
		const service = make();
		for (const path of paths) local.write(path, 1);
		await service.look("local");
		db.$client.pragma("wal_checkpoint(TRUNCATE)");
		db.$client.pragma("wal_autocheckpoint = 0");
		for (let flush = 0; flush < 144; flush += 1) {
			for (const path of paths) local.write(path, 1_000_000);
			for (const disk of local.disks.keys()) local.direct(1000, disk);
			pass(MIN);
			await service.look("local");
			service.flush();
		}
		const bytes = statSync(`${file}-wal`).size;
		console.log(
			`144 flushes wrote ${(bytes / 1e6).toFixed(1)} MB, ${Math.round(bytes / 144 / 1000)} kB each; the state is ${JSON.stringify(db.select().from(diskCountState).get()?.state).length} bytes`,
		);
		expect(bytes).toBeLessThan(40e6);
	});
});
