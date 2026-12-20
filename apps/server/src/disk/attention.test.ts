import { AttentionItem, type DiskNode, type Filesystem } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { DiskAttention, diskFullItems, growthItems } from "./attention.js";
import { compareDeep } from "./compare.js";
import { DiskStore } from "./store.js";

const GIB = 2 ** 30;

const fs = (over: Partial<Filesystem>): Filesystem => ({
	mount: "/",
	device: "",
	fsType: "ext4",
	kind: "local",
	sizeBytes: 100 * GIB,
	usedBytes: 0,
	freeBytes: 0,
	usedPercent: 0,
	...over,
});

describe("disk-full: local file systems above 85 % warn, above 95 % are errors", () => {
	test.each([
		[84.9, null],
		[85, null],
		[85.1, "warn"],
		[95, "warn"],
		[95.1, "error"],
		[100, "error"],
	])("%s percent is %s", (usedPercent, level) => {
		const items = diskFullItems([fs({ usedPercent })]);
		if (level === null) expect(items).toEqual([]);
		else expect(items[0]).toMatchObject({ id: "disk-full:/", level });
	});

	test("the item names the file system, how full it is and what is free, and links to the Overview", () => {
		const [item] = diskFullItems([
			fs({
				mount: "/var/lib/libvirt",
				usedPercent: 96.4,
				sizeBytes: 200 * GIB,
				usedBytes: 192.8 * GIB,
				freeBytes: 7.2 * GIB,
			}),
		]);
		expect(item).toMatchObject({
			id: "disk-full:/var/lib/libvirt",
			level: "error",
			title: "/var/lib/libvirt is 96 % full",
			href: "/disk",
		});
		expect(item?.detail).toContain("7.2 GiB free of 200.0 GiB");
		expect(AttentionItem.safeParse(item).success).toBe(true);
	});

	test("a NAS share is not warned about, and several file systems give several items", () => {
		const items = diskFullItems([
			fs({ mount: "/", usedPercent: 90 }),
			fs({ mount: "/mnt/neo/media", kind: "nas", usedPercent: 99 }),
			fs({ mount: "/data", usedPercent: 97 }),
		]);
		expect(items.map((i) => i.id)).toEqual(["disk-full:/", "disk-full:/data"]);
	});
});

// ---- growth ----

const leaf = (name: string, disk: number): DiskNode => ({
	name,
	disk,
	size: disk,
	dir: false,
});
const folder = (name: string, children: DiskNode[]): DiskNode => ({
	name,
	disk: children.reduce((s, c) => s + c.disk, 0),
	size: children.reduce((s, c) => s + c.disk, 0),
	dir: true,
	children,
});
/** Two trees of `/srv` with one child each that goes from `before` to `after` GiB. */
const grew = (before: number, after: number) =>
	growthItems(
		"/srv",
		compareDeep(
			folder("/srv", [leaf("x", before * GIB)]),
			folder("/srv", [leaf("x", after * GIB)]),
		),
	).filter((i) => i.id.endsWith(":/srv/x"));

describe("disk-growth: a node above 1 GiB that grew more than 10 GiB or 50 %", () => {
	test.each([
		["2 to 13 GiB (+11 GiB)", 2, 13, true],
		["2 to 12.5 GiB (+10.5 GiB)", 2, 12.5, true],
		["2 to 12 GiB (exactly +10 GiB, 500 %)", 2, 12, true],
		["50 to 60.5 GiB (+10.5 GiB, 21 %)", 50, 60.5, true],
		["50 to 60 GiB (exactly +10 GiB, 20 %)", 50, 60, false],
		["4 to 6.5 GiB (+62 %)", 4, 6.5, true],
		["4 to 6 GiB (exactly +50 %)", 4, 6, false],
		["4 to 5.9 GiB (+47 %)", 4, 5.9, false],
		["0.5 to 0.9 GiB (+80 %, but under the floor)", 0.5, 0.9, false],
		["0.5 to 1 GiB (exactly 1 GiB is not above)", 0.5, 1, false],
		["0.5 to 1.2 GiB (+140 %, just above the floor)", 0.5, 1.2, true],
		["20 to 15 GiB (it shrank)", 20, 15, false],
		["20 to 20 GiB (no change)", 20, 20, false],
	])("%s", (_label, before, after, flagged) => {
		expect(grew(before, after)).toHaveLength(flagged ? 1 : 0);
	});

	test("a folder that was not there before counts by the size rule only", () => {
		const a = folder("/srv", [leaf("old", 5 * GIB)]);
		const items = growthItems(
			"/srv",
			compareDeep(
				a,
				folder("/srv", [
					leaf("old", 5 * GIB),
					leaf("big", 12 * GIB),
					leaf("small", 3 * GIB),
				]),
			),
		);
		expect(items.map((i) => i.id)).toEqual(["disk-growth:/srv:/srv/big"]);
	});

	test("the item says how much it grew, from what to what, and links to the folder in the Space view", () => {
		const [item] = grew(2, 14);
		expect(item).toMatchObject({
			id: "disk-growth:/srv:/srv/x",
			level: "warn",
			title: "/srv/x grew by 12.0 GiB",
			href: "/disk/space/%2Fsrv/%2Fsrv%2Fx",
		});
		expect(item?.detail).toContain("2.0 GiB to 14.0 GiB");
		expect(AttentionItem.safeParse(item).success).toBe(true);
	});

	test("the folder that explains the growth is reported, not every folder above it", () => {
		const before = folder("/", [
			folder("var", [
				folder("lib", [
					folder("docker", [leaf("layers", 10 * GIB)]),
					leaf("other", 4 * GIB),
				]),
			]),
		]);
		const after = folder("/", [
			folder("var", [
				folder("lib", [
					folder("docker", [leaf("layers", 48 * GIB)]),
					leaf("other", 5 * GIB),
				]),
			]),
		]);
		const items = growthItems("/", compareDeep(before, after));
		expect(items.map((i) => i.id)).toEqual([
			"disk-growth:/:/var/lib/docker/layers",
		]);
	});

	test("a folder that grew in two parts, neither of which explains it alone, is reported with both parts", () => {
		const before = folder("/", [
			folder("data", [leaf("a", 10 * GIB), leaf("b", 10 * GIB)]),
		]);
		const after = folder("/", [
			folder("data", [leaf("a", 22 * GIB), leaf("b", 22 * GIB)]),
		]);
		const items = growthItems("/", compareDeep(before, after));
		expect(items.map((i) => i.id).sort()).toEqual([
			"disk-growth:/:/data/a",
			"disk-growth:/:/data/b",
		]);
	});

	test("a folder whose parts each grew a little (none qualifies) is reported itself", () => {
		const parts = (n: number) =>
			Array.from({ length: 8 }, (_, i) => leaf(`p${i}`, n * GIB));
		const items = growthItems(
			"/",
			compareDeep(
				folder("/", [folder("data", parts(20))]),
				folder("/", [folder("data", parts(22))]),
			),
		);
		// 8 x 2 GiB = +16 GiB for data; each part grew 2 GiB (10 %), none qualifies
		expect(items.map((i) => i.id)).toEqual(["disk-growth:/:/data"]);
	});

	test("at most five, the largest growth first", () => {
		const names = ["a", "b", "c", "d", "e", "f", "g"];
		const before = folder(
			"/",
			names.map((n) => leaf(n, 2 * GIB)),
		);
		const after = folder(
			"/",
			names.map((n, i) => leaf(n, (13 + i) * GIB)),
		);
		const items = growthItems("/", compareDeep(before, after));
		expect(items.map((i) => i.id)).toEqual(
			["g", "f", "e", "d", "c"].map((n) => `disk-growth:/:/${n}`),
		);
	});

	test("a very long path keeps the id within its limit and distinct", () => {
		const long = (tail: string) => `${"d/".repeat(110)}${tail}`;
		const mk = (tail: string, size: number) => {
			let node: DiskNode = leaf(tail, size * GIB);
			for (let i = 0; i < 110; i++) node = folder("d", [node]);
			return folder("/", [node]);
		};
		const items = growthItems(
			"/",
			compareDeep(mk("one", 2), mk("one", 20)),
		).concat(growthItems("/", compareDeep(mk("two", 2), mk("two", 20))));
		expect(items.length).toBeGreaterThanOrEqual(2);
		for (const item of items)
			expect(AttentionItem.safeParse(item).success).toBe(true);
		expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
		expect(long("x").length).toBeGreaterThan(200);
	});
});

// ---- the source that reads the store ----

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function rig() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	let now = 1_000;
	const store = new DiskStore(db, () => now);
	let filesystems: Filesystem[] = [];
	let failing = false;
	const errors: string[] = [];
	const source = new DiskAttention({
		filesystems: async () => {
			if (failing) throw new Error("no facts");
			return filesystems;
		},
		store,
		onError: (what) => errors.push(what),
	});
	const scan = async (
		root: string,
		tree: DiskNode,
		complete = true,
		how: { kind?: "local" | "nas"; origin?: "nightly" | "manual" } = {},
	) => {
		now += 1_000;
		const id = store.begin(root, how.kind ?? "local", how.origin ?? "nightly");
		await store.finish(id, {
			root,
			fsType: "ext4",
			device: "d",
			total: { disk: tree.disk, size: tree.size },
			files: 1,
			dirs: 1,
			unreadable: 0,
			skipped: [],
			complete,
			tree,
		});
		return id;
	};
	return {
		source,
		scan,
		errors,
		setFs: (list: Filesystem[]) => {
			filesystems = list;
		},
		fail: (v: boolean) => {
			failing = v;
		},
	};
}

describe("DiskAttention", () => {
	test("nothing before the first refresh, then the full file systems", async () => {
		const r = rig();
		r.setFs([fs({ usedPercent: 90 })]);
		expect(r.source.attention()).toEqual([]);
		await r.source.refresh();
		expect(r.source.attention().map((i) => i.id)).toEqual(["disk-full:/"]);
	});

	test("growth between the last two complete scans of a root, and the file systems, together", async () => {
		const r = rig();
		r.setFs([fs({ usedPercent: 97 })]);
		await r.scan("/srv", folder("/srv", [leaf("media", 20 * GIB)]));
		await r.scan("/srv", folder("/srv", [leaf("media", 40 * GIB)]));
		await r.source.refresh();
		expect(r.source.attention().map((i) => i.id)).toEqual([
			"disk-full:/",
			"disk-growth:/srv:/srv/media",
		]);
	});

	test("one scan is nothing to compare; an incomplete newer scan is not compared; the two newest complete ones are", async () => {
		const r = rig();
		await r.scan("/srv", folder("/srv", [leaf("m", 20 * GIB)]));
		await r.source.refresh();
		expect(r.source.attention()).toEqual([]);
		await r.scan("/srv", folder("/srv", [leaf("m", 45 * GIB)]), false);
		await r.source.refresh();
		expect(r.source.attention()).toEqual([]);
		await r.scan("/srv", folder("/srv", [leaf("m", 42 * GIB)]));
		await r.source.refresh();
		expect(r.source.attention().map((i) => i.id)).toEqual([
			"disk-growth:/srv:/srv/m",
		]);
	});

	test("a manual scan in between does not hide the night's growth: the last two nightly scans are compared (review m-4)", async () => {
		const r = rig();
		await r.scan("/srv", folder("/srv", [leaf("m", 20 * GIB)]));
		await r.scan("/srv", folder("/srv", [leaf("m", 40 * GIB)]));
		// Scan now at 10:00 finds the same sizes as the night
		await r.scan("/srv", folder("/srv", [leaf("m", 40 * GIB)]), true, {
			origin: "manual",
		});
		await r.source.refresh();
		expect(r.source.attention().map((i) => i.id)).toEqual([
			"disk-growth:/srv:/srv/m",
		]);
	});

	test("a NAS share is only scanned by hand, so its manual scans are compared (review m-4)", async () => {
		const r = rig();
		const nas = { kind: "nas", origin: "manual" } as const;
		await r.scan(
			"/mnt/neo/media",
			folder("/mnt/neo/media", [leaf("m", 20 * GIB)]),
			true,
			nas,
		);
		await r.scan(
			"/mnt/neo/media",
			folder("/mnt/neo/media", [leaf("m", 40 * GIB)]),
			true,
			nas,
		);
		await r.source.refresh();
		expect(r.source.attention()).toHaveLength(1);
	});

	test("roots are compared each against their own earlier scan, and the five largest growths of all roots are kept", async () => {
		const r = rig();
		for (const [root, grow] of [
			["/a", 30],
			["/b", 50],
			["/c", 40],
		] as const) {
			const mk = (n: number) =>
				folder(
					root,
					["1", "2"].map((k) => leaf(`f${k}`, n * GIB)),
				);
			await r.scan(root, mk(5));
			await r.scan(root, mk(5 + grow));
		}
		await r.source.refresh();
		const ids = r.source.attention().map((i) => i.id);
		expect(ids).toHaveLength(5);
		expect(ids[0]).toMatch(/^disk-growth:\/b:/);
	});

	test("a failing file system read keeps what was known and reports it; a later success replaces it", async () => {
		const r = rig();
		r.setFs([fs({ usedPercent: 90 })]);
		await r.source.refresh();
		r.fail(true);
		r.setFs([]);
		await r.source.refresh();
		expect(r.errors).toEqual(["the file systems for Home"]);
		expect(r.source.attention().map((i) => i.id)).toEqual(["disk-full:/"]);
		r.fail(false);
		await r.source.refresh();
		expect(r.source.attention()).toEqual([]);
	});

	test("every item passes the Home item schema", async () => {
		const r = rig();
		r.setFs([fs({ usedPercent: 99 })]);
		await r.scan("/srv", folder("/srv", [leaf("m", 3 * GIB)]));
		await r.scan("/srv", folder("/srv", [leaf("m", 33 * GIB)]));
		await r.source.refresh();
		for (const item of r.source.attention())
			expect(AttentionItem.safeParse(item).success).toBe(true);
	});
});
