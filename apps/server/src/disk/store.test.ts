import type { DiskNode, DiskScanResult } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { DiskStore, TREE_IDLE_MS } from "./store.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

let now = 1_000;
function make() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	now = 1_000;
	const store = new DiskStore(db, () => now);
	return { db, store };
}

const leaf = (name: string, disk: number, size = disk): DiskNode => ({
	name,
	disk,
	size,
	dir: false,
});
const folder = (name: string, children: DiskNode[]): DiskNode => ({
	name,
	disk: children.reduce((s, c) => s + c.disk, 0),
	size: children.reduce((s, c) => s + c.size, 0),
	dir: true,
	children,
});

const TREE = folder("/srv", [
	folder("a", [folder("deep", [leaf("x", 5)]), leaf("big", 100, 300)]),
	leaf("b", 20),
	{
		name: "2 smaller items",
		disk: 3,
		size: 3,
		dir: false,
		other: { count: 2 },
	},
]);

const result = (
	over: Partial<DiskScanResult> = {},
	tree: DiskNode = TREE,
): DiskScanResult => ({
	root: tree.name,
	fsType: "ext4",
	device: "/dev/sda2",
	total: { disk: tree.disk, size: tree.size },
	files: 4,
	dirs: 3,
	unreadable: 1,
	skipped: [],
	complete: true,
	tree,
	...over,
});

describe("DiskStore: a scan's life", () => {
	test("begin makes a running row, finish stores the totals and the gzip tree and reads back whole", async () => {
		const { store, db } = make();
		const id = store.begin("local", "/srv", "local");
		expect(store.get(id)).toMatchObject({
			id,
			root: "/srv",
			kind: "local",
			state: "running",
			startedAt: 1_000,
			finishedAt: null,
		});
		now = 5_000;
		await store.finish(id, result());
		expect(store.get(id)).toMatchObject({
			state: "done",
			startedAt: 1_000,
			finishedAt: 5_000,
			totalDisk: TREE.disk,
			totalSize: TREE.size,
			files: 4,
			dirs: 3,
			unreadable: 1,
			error: null,
		});
		expect(await store.tree(id)).toEqual(TREE);
		// the tree is stored compressed
		const blob = db.$client
			.prepare("select tree from disk_scan where id = ?")
			.pluck()
			.get(id) as Buffer;
		expect(blob[0]).toBe(0x1f);
		expect(blob[1]).toBe(0x8b);
	});

	test("an incomplete result is stored as `incomplete` with its partial tree", async () => {
		const { store } = make();
		const id = store.begin("local", "/srv", "local");
		await store.finish(id, result({ complete: false }));
		expect(store.get(id)?.state).toBe("incomplete");
		expect(await store.tree(id)).toEqual(TREE);
	});

	test("fail keeps the message (cut and without control characters) and no tree", async () => {
		const { store } = make();
		const id = store.begin("local", "/srv", "nas");
		now = 2_000;
		store.fail(id, `The helper\nfailed ${"x".repeat(900)}`);
		const row = store.get(id);
		expect(row).toMatchObject({
			state: "failed",
			finishedAt: 2_000,
			kind: "nas",
		});
		expect(row?.error?.startsWith("The helper failed")).toBe(true);
		expect(row?.error?.length).toBeLessThanOrEqual(500);
		expect(await store.tree(id)).toBeUndefined();
	});

	test("failRunning ends rows a stopped server left running, and touches nothing else", async () => {
		const { store } = make();
		const stale = store.begin("local", "/", "local");
		const done = store.begin("local", "/srv", "local");
		await store.finish(done, result());
		now = 9_000;
		expect(
			store.failRunning("local", "neod restarted while this scan ran"),
		).toBe(1);
		expect(store.get(stale)).toMatchObject({
			state: "failed",
			finishedAt: 9_000,
			error: "neod restarted while this scan ran",
		});
		expect(store.get(done)?.state).toBe("done");
		expect(store.running("local")).toEqual([]);
	});

	test("the mount points the walk skipped are stored with the scan and read back (review I-1); a running or failed row has none", async () => {
		const { store } = make();
		const id = store.begin("local", "/", "local");
		expect(store.get(id)?.skipped).toEqual([]);
		await store.finish(id, result({ skipped: ["/home", "/var/tmp"] }));
		expect(store.get(id)?.skipped).toEqual(["/home", "/var/tmp"]);
		expect(store.latest("local", "/")?.skipped).toEqual(["/home", "/var/tmp"]);
		const failed = store.begin("local", "/", "local");
		store.fail(failed, "x");
		expect(store.get(failed)?.skipped).toEqual([]);
	});

	test("the origin is recorded: a scan is manual unless it is told to be nightly (review m-4)", async () => {
		const { store } = make();
		const a = store.begin("local", "/", "local");
		const b = store.begin("local", "/", "local", "nightly");
		await store.finish(a, result());
		await store.finish(b, result());
		expect(
			store
				.history("local", "/")
				.map((h) => [h.id, h.origin])
				.sort(),
		).toEqual([
			[a, "manual"],
			[b, "nightly"],
		]);
	});

	test("an unknown id is undefined, never a throw", async () => {
		const { store } = make();
		expect(store.get(99)).toBeUndefined();
		expect(await store.tree(99)).toBeUndefined();
		expect(await store.subtree(99, "/srv")).toBeUndefined();
	});
});

describe("DiskStore: latest, last run, history", () => {
	test("latest is the newest scan of the root that has a tree; history lists those, newest first", async () => {
		const { store } = make();
		const a = store.begin("local", "/srv", "local");
		now = 2_000;
		await store.finish(a, result({ complete: false }));
		now = 3_000;
		const b = store.begin("local", "/srv", "local");
		now = 4_000;
		await store.finish(b, result());
		now = 5_000;
		const failed = store.begin("local", "/srv", "local");
		store.fail(failed, "no");
		now = 6_000;
		store.begin("local", "/srv", "local"); // still running
		const other = store.begin("local", "/", "local");
		await store.finish(other, result({}, folder("/", [leaf("z", 1)])));
		expect(store.latest("local", "/srv")?.id).toBe(b);
		expect(store.lastRun("local", "/srv")?.id).toBe(failed);
		expect(store.history("local", "/srv").map((h) => h.id)).toEqual([b, a]);
		expect(store.history("local", "/srv")[0]).toEqual({
			id: b,
			startedAt: 3_000,
			finishedAt: 4_000,
			state: "done",
			totalDisk: TREE.disk,
			kind: "local",
			origin: "manual",
		});
		expect(store.latest("local", "/never")).toBeUndefined();
		expect(store.history("local", "/never")).toEqual([]);
		expect(store.lastRun("local", "/never")).toBeUndefined();
	});

	test("lastStartedAt is the start of the newest scan of any root and any state, null with none", async () => {
		const { store } = make();
		expect(store.lastStartedAt("local")).toBeNull();
		now = 2_000;
		store.begin("local", "/", "local");
		now = 7_000;
		const failed = store.begin("local", "/srv", "nas");
		store.fail(failed, "x");
		expect(store.lastStartedAt("local")).toBe(7_000);
	});

	test("lastStartedAt can look at local file systems only: a NAS scan is not the night's scan (review m-4)", async () => {
		const { store } = make();
		now = 2_000;
		store.begin("local", "/", "local");
		now = 7_000;
		store.begin("local", "/mnt/neo/media", "nas");
		expect(store.lastStartedAt("local", "local")).toBe(2_000);
		expect(store.lastStartedAt("local", "nas")).toBe(7_000);
		expect(store.lastStartedAt("local")).toBe(7_000);
	});

	test("lastStartedAt can look at nightly scans only (review m-17)", async () => {
		const { store } = make();
		now = 2_000;
		store.begin("local", "/", "local", "nightly");
		now = 7_000;
		store.begin("local", "/", "local");
		expect(store.lastStartedAt("local", "local", "nightly")).toBe(2_000);
		expect(store.lastStartedAt("local", "local")).toBe(7_000);
		expect(store.lastStartedAt("local", "nas", "nightly")).toBeNull();
	});

	test("roots lists every root that has a scan with a tree, once, in name order", async () => {
		const { store } = make();
		expect(store.roots("local")).toEqual([]);
		for (const root of ["/srv", "/", "/srv", "/mnt/neo/media"]) {
			const id = store.begin("local", root, "local");
			await store.finish(id, result({}, folder(root, [leaf("x", 1)])));
		}
		const failed = store.begin("local", "/data", "local");
		store.fail(failed, "x");
		store.begin("local", "/running", "local");
		expect(store.roots("local")).toEqual(["/", "/mnt/neo/media", "/srv"]);
	});

	test("running lists the rows that run now", async () => {
		const { store } = make();
		const a = store.begin("local", "/", "local");
		const b = store.begin("local", "/srv", "local");
		await store.finish(b, result());
		expect(store.running("local").map((r) => r.id)).toEqual([a]);
	});
});

describe("DiskStore: retention", () => {
	test("keeps the newest 30 finished scans of a root, drops the older, leaves running rows and other roots alone", async () => {
		const { store } = make();
		const ids: number[] = [];
		for (let i = 0; i < 35; i++) {
			now = 10_000 + i;
			const id = store.begin("local", "/srv", "local");
			await store.finish(id, result());
			ids.push(id);
		}
		const running = store.begin("local", "/srv", "local");
		const otherRoot = store.begin("local", "/", "local");
		await store.finish(otherRoot, result({}, folder("/", [leaf("z", 1)])));
		const failed = store.begin("local", "/srv", "local");
		store.fail(failed, "x");
		store.prune("local", "/srv");
		const left = store.history("local", "/srv").map((h) => h.id);
		// the failed row does not count: the newest 30 that have a tree stay (review m-3)
		expect(left).toEqual(ids.slice(-30).reverse());
		expect(store.get(ids[0] as number)).toBeUndefined();
		expect(store.get(ids[4] as number)).toBeUndefined();
		expect(store.get(ids[5] as number)?.state).toBe("done");
		expect(store.get(running)?.state).toBe("running");
		expect(store.get(otherRoot)?.state).toBe("done");
		expect(store.get(failed)?.state).toBe("failed");
	});

	test("failed rows do not count toward the 30 and do not push good trees out; only the newest 5 failed ones stay (review m-3)", async () => {
		const { store } = make();
		const good: number[] = [];
		for (let i = 0; i < 30; i++) {
			now = 10_000 + i;
			const id = store.begin("local", "/srv", "local");
			await store.finish(id, result());
			good.push(id);
		}
		const failed: number[] = [];
		for (let i = 0; i < 40; i++) {
			now = 20_000 + i;
			const id = store.begin("local", "/srv", "local");
			store.fail(id, "the helper is missing");
			failed.push(id);
			store.prune("local", "/srv");
		}
		expect(store.history("local", "/srv").map((h) => h.id)).toEqual(
			[...good].reverse(),
		);
		for (const id of failed.slice(0, -5)) expect(store.get(id)).toBeUndefined();
		for (const id of failed.slice(-5))
			expect(store.get(id)?.state).toBe("failed");
	});

	test("fewer than 30 are all kept", async () => {
		const { store } = make();
		for (let i = 0; i < 3; i++) {
			const id = store.begin("local", "/srv", "local");
			await store.finish(id, result());
		}
		store.prune("local", "/srv");
		expect(store.history("local", "/srv")).toHaveLength(3);
	});
});

describe("DiskStore.subtree", () => {
	test("the node at a path with its children one level down, each without its own children", async () => {
		const { store } = make();
		const id = store.begin("local", "/srv", "local");
		await store.finish(id, result());
		const a = await store.subtree(id, "/srv/a");
		expect(a).toEqual({
			name: "a",
			disk: 105,
			size: 305,
			dir: true,
			children: [
				{ name: "deep", disk: 5, size: 5, dir: true },
				{ name: "big", disk: 100, size: 300, dir: false },
			],
		});
	});

	test("a depth of 2 keeps the grandchildren too and cuts off below them; the default is one level", async () => {
		const { store } = make();
		const id = store.begin("local", "/srv", "local");
		await store.finish(id, result());
		const two = await store.subtree(id, "/srv", 2);
		const a = two?.children?.find((c) => c.name === "a");
		expect(a?.children?.map((c) => c.name)).toEqual(["deep", "big"]);
		expect(a?.children?.every((c) => c.children === undefined)).toBe(true);
		const one = await store.subtree(id, "/srv");
		expect(one?.children?.every((c) => c.children === undefined)).toBe(true);
		const three = await store.subtree(id, "/srv", 3);
		const deep = three?.children
			?.find((c) => c.name === "a")
			?.children?.find((c) => c.name === "deep");
		expect(deep?.children?.map((c) => c.name)).toEqual(["x"]);
	});

	test("the root path gives the root with its children, and `other` nodes come along", async () => {
		const { store } = make();
		const id = store.begin("local", "/srv", "local");
		await store.finish(id, result());
		const root = await store.subtree(id, "/srv");
		expect(root?.name).toBe("/srv");
		expect(root?.children?.map((c) => c.name)).toEqual([
			"a",
			"b",
			"2 smaller items",
		]);
		expect(root?.children?.every((c) => c.children === undefined)).toBe(true);
	});

	test("a leaf has no children, and an unknown or other-root path is undefined", async () => {
		const { store } = make();
		const id = store.begin("local", "/srv", "local");
		await store.finish(id, result());
		expect(await store.subtree(id, "/srv/b")).toEqual({
			name: "b",
			disk: 20,
			size: 20,
			dir: false,
		});
		expect(await store.subtree(id, "/srv/nope")).toBeUndefined();
		expect(await store.subtree(id, "/srv/a/nope/x")).toBeUndefined();
		expect(await store.subtree(id, "/etc")).toBeUndefined();
		expect(await store.subtree(id, "/srvx")).toBeUndefined();
		// an `other` node is never a path
		expect(await store.subtree(id, "/srv/2 smaller items")).toBeUndefined();
	});

	test("under the root `/` the paths are plain", async () => {
		const { store } = make();
		const tree = folder("/", [folder("var", [leaf("log", 7)])]);
		const id = store.begin("local", "/", "local");
		await store.finish(id, result({}, tree));
		expect(
			(await store.subtree(id, "/var"))?.children?.map((c) => c.name),
		).toEqual(["log"]);
		expect((await store.subtree(id, "/"))?.name).toBe("/");
	});
});

describe("DiskStore: the parsed trees are kept (review m-8)", () => {
	/** Damages the stored blob behind the store's back: what a cached tree must not notice, and a fresh read must. */
	const damage = (db: ReturnType<typeof make>["db"], id: number) =>
		db.$client
			.prepare("update disk_scan set tree = x'00' where id = ?")
			.run(id);

	const finished = async (store: DiskStore, root = "/srv") => {
		const id = store.begin("local", root, "local");
		await store.finish(id, result());
		return id;
	};

	test("a tree is read once: the second ask is served without reading the row again", async () => {
		const { store, db } = make();
		const id = await finished(store);
		expect(await store.tree(id)).toEqual(TREE);
		damage(db, id);
		expect(await store.tree(id)).toEqual(TREE);
		expect((await store.subtree(id, "/srv/a", 1))?.name).toBe("a");
	});

	test("asks that come together share one read", async () => {
		const { store, db } = make();
		const id = await finished(store);
		const [a, b] = await Promise.all([store.tree(id), store.tree(id)]);
		expect(a).toBe(b);
		damage(db, id);
		expect(await store.tree(id)).toBe(a);
	});

	test("only the three most recently used trees are kept", async () => {
		const { store, db } = make();
		const ids = [
			await finished(store, "/a"),
			await finished(store, "/b"),
			await finished(store, "/c"),
			await finished(store, "/d"),
		];
		for (const id of ids) await store.tree(id);
		for (const id of ids) damage(db, id);
		// the first was pushed out by the fourth: read again, and found damaged
		expect(await store.tree(ids[0] as number)).toBeUndefined();
		// the others are still the parsed ones (the damaged ask above took a place, so look at the newest first)
		expect(await store.tree(ids[3] as number)).toEqual(TREE);
		expect(await store.tree(ids[2] as number)).toEqual(TREE);
	});

	test("a scan without a tree is not remembered as having none: the result that comes later is read", async () => {
		const { store } = make();
		const id = store.begin("local", "/srv", "local");
		expect(await store.tree(id)).toBeUndefined();
		await store.finish(id, result());
		expect(await store.tree(id)).toEqual(TREE);
	});

	test("a pruned or discarded scan is gone from the cache, not served from it", async () => {
		const { store } = make();
		const ids: number[] = [];
		for (let i = 0; i < 31; i++) {
			now = 10_000 + i;
			ids.push(await finished(store));
		}
		const oldest = ids[0] as number;
		expect(await store.tree(oldest)).toEqual(TREE);
		store.prune("local", "/srv");
		expect(store.get(oldest)).toBeUndefined();
		expect(await store.tree(oldest)).toBeUndefined();

		const running = store.begin("local", "/srv", "local");
		store.discard(running);
		expect(await store.tree(running)).toBeUndefined();
	});
});

describe("DiskStore: the kept trees expire and a failed read is not kept (review 1, m-3)", () => {
	test("the parsed trees are let go after ten idle minutes: the next ask reads the row again", async () => {
		vi.useFakeTimers();
		try {
			const { store, db } = make();
			const id = store.begin("local", "/srv", "local");
			await store.finish(id, result());
			expect(await store.tree(id)).toEqual(TREE);
			// still served from memory while it is used
			db.$client
				.prepare("update disk_scan set tree = x'00' where id = ?")
				.run(id);
			await vi.advanceTimersByTimeAsync(TREE_IDLE_MS - 1_000);
			expect(await store.tree(id)).toEqual(TREE);
			await vi.advanceTimersByTimeAsync(TREE_IDLE_MS - 1_000);
			expect(await store.tree(id)).toEqual(TREE);
			// idle for the whole time: gone, and the (damaged) row is read again
			await vi.advanceTimersByTimeAsync(TREE_IDLE_MS + 1_000);
			expect(await store.tree(id)).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	test("a read that throws is not remembered: the next ask tries again", async () => {
		const { store, db } = make();
		const id = store.begin("local", "/srv", "local");
		await store.finish(id, result());
		const real = db.select.bind(db);
		let calls = 0;
		const spy = vi.spyOn(db, "select").mockImplementation(((
			...args: unknown[]
		) => {
			calls += 1;
			if (calls === 1) throw new Error("database is locked");
			return (real as (...a: unknown[]) => unknown)(...args);
		}) as never);
		await expect(store.tree(id)).rejects.toThrow("database is locked");
		expect(await store.tree(id)).toEqual(TREE);
		spy.mockRestore();
	});
});

describe("DiskStore: two computers with the same roots", () => {
	const BOX = "box-0a1b2c3d";
	const mine = folder("/", [leaf("mine", 10)]);
	const theirs = folder("/", [leaf("theirs", 99)]);

	/** `/` scanned on both, the box later. */
	async function both() {
		const made = make();
		const { store } = made;
		const here = store.begin("local", "/", "local", "nightly");
		await store.finish(here, result({}, mine));
		now = 8_000;
		const there = store.begin(BOX, "/", "local");
		await store.finish(there, result({}, theirs));
		return { ...made, here, there };
	}

	test("a scan says which computer it is of", async () => {
		const { store, here, there } = await both();
		expect(store.get(here)?.box).toBe("local");
		expect(store.get(there)?.box).toBe(BOX);
	});

	test("no question about one computer is answered with a scan of the other", async () => {
		const { store, here, there } = await both();
		expect(store.latest("local", "/")?.id).toBe(here);
		expect(store.latest(BOX, "/")?.id).toBe(there);
		expect(store.history("local", "/").map((h) => h.id)).toEqual([here]);
		expect(store.history(BOX, "/").map((h) => h.id)).toEqual([there]);
		expect(store.lastRun("local", "/")?.id).toBe(here);
		expect(store.lastRun(BOX, "/")?.id).toBe(there);
		expect(store.lastStartedAt("local")).toBe(1_000);
		expect(store.lastStartedAt(BOX)).toBe(8_000);
		expect(store.lastStartedAt(BOX, "local", "nightly")).toBeNull();
		await store.finish(store.begin(BOX, "/data", "local"), result());
		expect(store.roots("local")).toEqual(["/"]);
		expect(store.roots(BOX)).toEqual(["/", "/data"]);
		expect(store.boxes()).toEqual([BOX, "local"]);
	});

	test("the running scans of one computer are its own, and only they are ended", async () => {
		const { store } = await both();
		const here = store.begin("local", "/srv", "local");
		const there = store.begin(BOX, "/srv", "local");
		expect(store.running("local").map((r) => r.id)).toEqual([here]);
		expect(store.running(BOX).map((r) => r.id)).toEqual([there]);
		expect(store.failRunning(BOX, "gone")).toBe(1);
		expect(store.get(here)?.state).toBe("running");
		expect(store.get(there)?.state).toBe("failed");
	});

	test("prune counts the scans of each computer on its own", async () => {
		const { store } = make();
		for (let i = 0; i < 31; i++) {
			now += 10;
			for (const box of ["local", BOX])
				await store.finish(store.begin(box, "/", "local"), result());
		}
		store.prune(BOX, "/");
		expect(store.history(BOX, "/")).toHaveLength(30);
		expect(store.history("local", "/")).toHaveLength(31);
	});

	test("forgetting a box removes its rows and its trees, the ones in memory too, and nothing of this server", async () => {
		const { store, here, there, db } = await both();
		expect(await store.tree(there)).toEqual(theirs);
		const running = store.begin(BOX, "/srv", "local");
		store.forgetBox(BOX);
		expect(store.get(there)).toBeUndefined();
		expect(store.get(running)).toBeUndefined();
		expect(await store.tree(there)).toBeUndefined();
		expect(await store.tree(here)).toEqual(mine);
		expect(
			db.$client.prepare("select distinct box from disk_scan").pluck().all(),
		).toEqual(["local"]);
		// what a scan that still ran then stores goes nowhere
		await store.finish(running, result());
		expect(store.get(running)).toBeUndefined();
	});

	test("the trees of a box stay under a limit over all its roots, the oldest go first, and no other computer loses one", async () => {
		const { store: open, here, there, db } = await both();
		const bytes = db.$client
			.prepare("select length(tree) from disk_scan where id = ?")
			.pluck()
			.get(there) as number;
		// room for three such scans, not for four
		const store = new DiskStore(db, () => now, {
			boxBytes: Math.round((bytes + 505) * 3.5),
		});
		const other = open.begin("box-0000000f", "/", "local");
		await open.finish(other, result({}, theirs));
		const ids: number[] = [];
		// a box that calls its mounts something else each time is pruned all the same
		for (const root of ["/a", "/b", "/c", "/d"]) {
			now += 1_000;
			const id = store.begin(BOX, root, "local", "nightly");
			await store.finish(id, result({ root }, theirs));
			store.prune(BOX, root);
			ids.push(id);
		}
		expect(store.get(there)).toBeUndefined();
		expect(ids.map((id) => store.get(id) !== undefined)).toEqual([
			false,
			true,
			true,
			true,
		]);
		expect(await store.tree(ids[0] as number)).toBeUndefined();
		expect(store.get(here)).toBeDefined();
		expect(store.get(other)).toBeDefined();
	});

	test("a root a box does not name any more goes with its scans once the last one is old", async () => {
		const { store, here, there } = await both();
		const kept = store.begin(BOX, "/srv", "local");
		await store.finish(kept, { ...result(), root: "/srv" });
		now += 1_000;
		const before = now;
		const young = store.begin(BOX, "/usb", "local");
		store.fail(young, "no");
		expect(store.dropRoots(BOX, ["/srv"], before)).toEqual(["/"]);
		expect(store.get(there)).toBeUndefined();
		expect(store.get(kept)).toBeDefined();
		expect(store.get(young)).toBeDefined();
		expect(store.dropRoots("local", [], before)).toEqual([]);
		expect(store.get(here)).toBeDefined();
	});

	test("this server is never forgotten", async () => {
		const { store, here } = await both();
		store.forgetBox("local");
		expect(store.get(here)).toBeDefined();
	});
});
