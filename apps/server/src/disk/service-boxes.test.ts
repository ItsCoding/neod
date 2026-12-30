import type { HostDrivers } from "@neo/host";
import type { JobKind } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { type DiskBoxes, DiskService } from "./service.js";
import { DiskStore } from "./store.js";

// The Disk app's service with more than one computer.

const GIB = 2 ** 30;
const BOX = "box-0a1b2c3d";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const mount = (
	path: string,
	fstype: string | undefined = "ext4",
	used = 10,
) => ({
	mount: path,
	...(fstype === undefined ? {} : { fstype }),
	totalBytes: 100 * GIB,
	usedBytes: used * GIB,
});

interface Params {
	box?: string;
	boxName?: string;
	roots?: { root: string }[];
	origin?: string;
}
interface Job {
	id: string;
	kind: JobKind;
	params: Params;
}

function rig() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	let now = Date.UTC(2026, 11, 1, 12);
	const store = new DiskStore(db, () => now);
	const told: ReturnType<DiskBoxes["filesystems"]> = {
		mounts: [mount("/", "ext4", 80), mount("/srv/archive", "xfs")],
		state: "live",
		asOf: 5,
	};
	const boxes = new Map([[BOX, { name: "garage", told }]]);
	const started: { kind: string; params: Params }[] = [];
	const cancelled: string[] = [];
	const active: Job[] = [];
	const jobs = {
		start: async (kind: JobKind, params: Params) => {
			started.push({ kind, params });
			const id = `job${started.length}`;
			active.push({ id, kind, params });
			return { id };
		},
		list: (filter?: { kind?: JobKind }) =>
			active.filter((j) => !filter?.kind || j.kind === filter.kind),
		activeParams: (kind: JobKind) => active.filter((j) => j.kind === kind),
		activeOn: (box: string) => active.filter((j) => j.params.box === box),
		cancel: async (id: string) => {
			cancelled.push(id);
			active.splice(
				active.findIndex((j) => j.id === id),
				1,
			);
		},
	};
	const errors: string[] = [];
	const logged: string[] = [];
	let measured = false;
	const service = new DiskService({
		store,
		jobs: jobs as never,
		host: {
			activity: { facts: async () => ({ mounts: [mount("/", "ext4", 40)] }) },
		} as unknown as HostDrivers,
		boxes: {
			list: () => [...boxes].map(([id, { name }]) => ({ id, name })),
			filesystems: (box) => {
				const found = boxes.get(box);
				if (!found) throw new Error("not asked before");
				return found.told;
			},
			measured: () => measured,
		},
		clock: () => now,
		zone: "UTC",
		log: (line) => logged.push(line),
		onError: (what, error) => errors.push(`${what}: ${String(error)}`),
	});
	return {
		started,
		cancelled,
		active,
		errors,
		logged,
		setMeasured: (value: boolean) => {
			measured = value;
		},
		db,
		store,
		service,
		told,
		boxes,
		at: (value: number) => {
			now = value;
		},
	};
}

describe("the file systems of a second box", () => {
	test("are the ones it told, with their space, and never this server's", async () => {
		const { service } = rig();
		expect(await service.filesystems(BOX)).toEqual([
			{
				mount: "/",
				device: "",
				fsType: "ext4",
				kind: "local",
				sizeBytes: 100 * GIB,
				usedBytes: 80 * GIB,
				freeBytes: 20 * GIB,
				usedPercent: 80,
			},
			expect.objectContaining({ mount: "/srv/archive", fsType: "xfs" }),
		]);
		expect(
			(await service.filesystems("local")).map((f) => f.usedPercent),
		).toEqual([40]);
	});

	test("a type its helper does not scan, a network share, a mount told twice and a path that is none are left out", async () => {
		const r = rig();
		r.told.mounts = [
			mount("/", "ext4", 1),
			mount("/", "ext4", 2),
			mount("/mnt/share", "nfs4"),
			mount("/tank", "zfs"),
			mount("/srv/../etc"),
			mount("relative"),
			mount("/half \ud800"),
			{ ...mount("/empty"), totalBytes: 0 },
		];
		expect(
			(await r.service.filesystems(BOX)).map((f) => [f.mount, f.usedPercent]),
		).toEqual([["/", 1]]);
	});

	test("a kept list has no types: the ones that were scanned are shown", async () => {
		const r = rig();
		r.told.state = "away";
		r.told.mounts = [mount("/", undefined), mount("/boot/efi", undefined)];
		r.told.mounts = r.told.mounts.map(({ fstype: _none, ...rest }) => rest);
		expect(await r.service.filesystems(BOX)).toEqual([]);
		r.store.fail(r.store.begin(BOX, "/", "local"), "x");
		// a scan of this server's `/boot/efi` says nothing of the box's
		r.store.fail(r.store.begin("local", "/boot/efi", "local"), "x");
		expect((await r.service.filesystems(BOX)).map((f) => f.mount)).toEqual([
			"/",
		]);
	});

	test("a box there is not is NOT_FOUND", async () => {
		const { service } = rig();
		for (const ask of [
			() => service.filesystems("box-ffffffff"),
			() => service.status("box-ffffffff"),
		])
			await expect(ask()).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(() => service.assertKnown("box-ffffffff")).toThrow();
		expect(() => service.assertKnown("local")).not.toThrow();
	});
});

describe("the status of a second box", () => {
	test("has the last runs of its own roots, whether it answers and since when it is known", async () => {
		const r = rig();
		const mine = r.store.begin("local", "/", "local");
		r.store.fail(mine, "mine");
		const theirs = r.store.begin(BOX, "/", "local");
		r.store.fail(theirs, "theirs");
		r.told.state = "away";
		const status = await r.service.status(BOX);
		expect(status.box).toEqual({ state: "away", asOf: 5 });
		expect(status.roots.map((x) => [x.root, x.last?.id ?? null])).toEqual([
			["/", theirs],
			["/srv/archive", null],
		]);
		const here = await r.service.status("local");
		expect(here.box).toBeNull();
		expect(here.roots.map((x) => x.last?.id)).toEqual([mine]);
	});
});

const boxesOf = (r: ReturnType<typeof rig>) =>
	r.started.map((s) => s.params.box ?? "local");

describe("a scan of a second box", () => {
	test("is of its own file systems, all of them or one", async () => {
		const r = rig();
		await r.service.startScan({ box: BOX });
		expect(r.started[0]?.params).toEqual({
			box: BOX,
			boxName: "garage",
			roots: [
				{ root: "/", kind: "local" },
				{ root: "/srv/archive", kind: "local" },
			],
			origin: "manual",
		});
		r.active.length = 0;
		await r.service.startScan({ box: BOX, root: "/srv/archive" });
		expect(r.started[1]?.params.roots).toEqual([
			{ root: "/srv/archive", kind: "local" },
		]);
		r.active.length = 0;
		// a root of the box is none of this server, and the other way round
		await expect(
			r.service.startScan({ root: "/srv/archive" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			r.service.startScan({ box: BOX, root: "/data" }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("goes on beside one of this server, but not beside another of its own", async () => {
		const r = rig();
		await r.service.startScan({});
		await r.service.startScan({ box: BOX });
		expect(boxesOf(r)).toEqual(["local", BOX]);
		for (const box of ["local", BOX])
			await expect(r.service.startScan({ box })).rejects.toMatchObject({
				code: "CONFLICT",
			});
		const here = await r.service.status("local");
		const there = await r.service.status(BOX);
		expect([here.running?.id, here.others]).toEqual(["job1", [BOX]]);
		expect([there.running?.id, there.others]).toEqual(["job2", ["local"]]);
	});

	test("two starts at the same moment on both computers are two jobs", async () => {
		const r = rig();
		const [a, b] = await Promise.all([
			r.service.startScan({ root: "/" }),
			r.service.startScan({ box: BOX, root: "/" }),
		]);
		expect(a.jobId).not.toBe(b.jobId);
	});

	test("while a stopped one still ends on its computer another is refused with a sentence, not started to fail", async () => {
		const { service, started } = rig();
		service.walkBegan(BOX);
		await expect(service.startScan({ box: BOX })).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"The scan that was stopped is still ending. Try again in a minute.",
		});
		await service.startScan({});
		expect(started).toHaveLength(1);
		service.walkEnded(BOX);
		await service.startScan({ box: BOX });
		expect(started).toHaveLength(2);
	});

	test("Stop ends the one that is named", async () => {
		const r = rig();
		await r.service.startScan({});
		await expect(r.service.stopScan(BOX)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await r.service.startScan({ box: BOX });
		await r.service.stopScan(BOX);
		expect(r.cancelled).toEqual(["job2"]);
	});

	test("a box that is off, or on another release, is refused with a sentence that says so", async () => {
		const r = rig();
		r.told.state = "away";
		await expect(r.service.startScan({ box: BOX })).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "garage is offline",
		});
		r.told.state = "old";
		await expect(r.service.startScan({ box: BOX })).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message:
				"garage runs another release of neod. Its disks can be scanned once both run the same one.",
		});
		await expect(
			r.service.startScan({ box: "box-ffffffff" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(r.started).toEqual([]);
	});

	test("ends when the box is taken off the list", async () => {
		const r = rig();
		await r.service.startScan({});
		await r.service.startScan({ box: BOX });
		await r.service.forgetBox(BOX);
		expect(r.cancelled).toEqual(["job2"]);
	});
});

describe("the roots a second box does not name any more", () => {
	const DAY = 24 * 3_600_000;
	const T = Date.UTC(2026, 11, 1, 12);

	test("lose their scans after 30 days, but not while the box is off or says nothing", () => {
		const r = rig();
		const old = r.store.begin(BOX, "/mnt/usb", "local");
		r.store.fail(old, "no");
		r.store.fail(r.store.begin(BOX, "/", "local"), "no");
		r.at(T + 29 * DAY);
		expect(r.service.dropUnnamed(BOX)).toEqual([]);
		r.at(T + 31 * DAY);
		r.told.state = "away";
		expect(r.service.dropUnnamed(BOX)).toEqual([]);
		r.told.state = "live";
		const { mounts } = r.told;
		r.told.mounts = [];
		expect(r.service.dropUnnamed(BOX)).toEqual([]);
		r.told.mounts = mounts;
		expect(r.service.dropUnnamed(BOX)).toEqual(["/mnt/usb"]);
		expect(r.store.get(old)).toBeUndefined();
		// it still names `/`, whenever that was scanned
		expect(r.store.lastRun(BOX, "/")).toBeDefined();
		expect(r.service.dropUnnamed("local")).toEqual([]);
	});
});

describe("the night of a second box", () => {
	const night = (hm: string, day = "02") =>
		Date.parse(`2026-12-${day}T${hm}:00Z`);

	test("starts at the same time as this server's, once", async () => {
		const r = rig();
		await r.service.tick(night("03:59"));
		expect(r.started).toEqual([]);
		await r.service.tick(night("04:00"));
		expect(boxesOf(r)).toEqual(["local", BOX]);
		expect(r.started[1]?.params.origin).toBe("nightly");
		r.active.length = 0;
		await r.service.tick(night("04:10"));
		expect(r.started).toHaveLength(2);
		await r.service.tick(night("04:00", "03"));
		expect(r.started).toHaveLength(4);
	});

	test("a box that is off is not woken: it is scanned when it comes until 10:00, else not and without an error", async () => {
		const r = rig();
		r.told.state = "away";
		await r.service.tick(night("04:00"));
		await r.service.tick(night("06:00"));
		expect(boxesOf(r)).toEqual(["local"]);
		r.told.state = "live";
		await r.service.tick(night("08:30"));
		expect(boxesOf(r)).toEqual(["local", BOX]);

		const late = rig();
		late.told.state = "away";
		await late.service.tick(night("04:00"));
		await late.service.tick(night("09:59"));
		late.told.state = "live";
		await late.service.tick(night("10:00"));
		expect(boxesOf(late)).toEqual(["local"]);
		expect(late.errors).toEqual([]);
		expect(late.store.lastRun(BOX, "/")).toBeUndefined();
	});

	test("a box that is there but has not said yet what it has is asked again", async () => {
		const r = rig();
		const { mounts } = r.told;
		r.told.mounts = [];
		await r.service.tick(night("04:00"));
		expect(boxesOf(r)).toEqual(["local"]);
		r.told.mounts = mounts;
		await r.service.tick(night("04:01"));
		expect(boxesOf(r)).toEqual(["local", BOX]);
	});

	test("it waits for the jobs that work on it and for a check of its hardware, not for this server's", async () => {
		const r = rig();
		r.active.push({ id: "b", kind: "image.build", params: {} });
		await r.service.tick(night("04:00"));
		// this server waits, the box does not
		expect(boxesOf(r)).toEqual([BOX]);

		const other = rig();
		other.active.push({ id: "b", kind: "vm.backup", params: { box: BOX } });
		other.setMeasured(true);
		await other.service.tick(night("04:00"));
		expect(boxesOf(other)).toEqual([]);
		other.active.length = 0;
		await other.service.tick(night("04:06"));
		expect(boxesOf(other)).toEqual(["local"]);
		other.setMeasured(false);
		await other.service.tick(night("04:12"));
		expect(boxesOf(other)).toEqual(["local", BOX]);
	});

	test.each(["vm.restore", "machine.move"] as const)(
		"it waits for a %s that works on the box",
		async (kind) => {
			const r = rig();
			r.active.push({ id: "b", kind, params: { box: BOX } });
			await r.service.tick(night("04:00"));
			expect(boxesOf(r)).toEqual(["local"]);
			r.active.splice(0);
			await r.service.tick(night("04:06"));
			expect(boxesOf(r)).toEqual(["local", BOX]);
		},
	);

	test("a night that waited and was cut off when the box went away does not shorten the next one", async () => {
		const r = rig();
		const backup: Job = { id: "b", kind: "vm.backup", params: { box: BOX } };
		r.active.push(backup);
		await r.service.tick(night("04:00"));
		r.told.state = "away";
		await r.service.tick(night("04:30"));
		await r.service.tick(night("10:30"));
		// the next night a backup runs again, for half an hour
		r.told.state = "live";
		r.active.splice(0, r.active.length, backup);
		await r.service.tick(night("04:00", "03"));
		expect(r.logged).toEqual([]);
		r.active.splice(0);
		await r.service.tick(night("04:30", "03"));
		expect(boxesOf(r).filter((b) => b === BOX)).toHaveLength(1);
	});

	test("giving up after 3 hours is logged with the name of the box, once", async () => {
		const r = rig();
		r.active.push({ id: "b", kind: "vm.backup", params: { box: BOX } });
		await r.service.tick(night("04:00"));
		await r.service.tick(night("07:00"));
		await r.service.tick(night("07:10"));
		const ofBox = r.logged.filter((line) => line.includes("garage"));
		expect(ofBox).toHaveLength(1);
		expect(ofBox[0]).toMatch(/^The nightly disk scan of garage gave up: /);
	});

	test("a scan that was stopped and still ends on the box is waited for", async () => {
		const r = rig();
		r.service.walkBegan(BOX);
		await r.service.tick(night("04:00"));
		expect(boxesOf(r)).toEqual(["local"]);
		r.service.walkEnded(BOX);
		await r.service.tick(night("04:01"));
		expect(boxesOf(r)).toEqual(["local", BOX]);
	});

	test("a manual scan of the box, and a nightly one of this server, are not its night", async () => {
		const r = rig();
		r.at(night("04:05"));
		r.store.begin(BOX, "/", "local");
		r.store.begin("local", "/", "local", "nightly");
		await r.service.tick(night("04:10"));
		expect(boxesOf(r)).toEqual([BOX]);
	});

	test("one box that cannot be started does not keep the others from their night", async () => {
		const r = rig();
		const second = "box-0000000f";
		r.boxes.set(second, {
			name: "cellar",
			told: { mounts: [mount("/")], state: "live", asOf: 1 },
		});
		const { told } = r.boxes.get(BOX) ?? {};
		Object.defineProperty(told, "mounts", {
			get() {
				throw new Error("broken");
			},
		});
		await r.service.tick(night("04:00"));
		expect(boxesOf(r)).toEqual(["local", second]);
		expect(r.errors).toHaveLength(1);
	});
});
