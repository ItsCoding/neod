import {
	type DiskNode,
	type DiskScanResult,
	type Filesystem,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { z } from "zod";
import { LOOKING } from "../access/reads.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { DiskStore } from "../disk/store.js";
import { appRouter } from "./index.js";

let db: Db;
let now: number;
let active: boolean;
let store: DiskStore;
let started: { box?: string; root?: string }[];
let stopped: number;
let stoppedOf: string;
let running: boolean;
let asked: string[][];
let askedOf: string[];

const BOX = "box-0a1b2c3d";
const FS: Filesystem[] = [
	{
		mount: "/",
		device: "",
		fsType: "ext4",
		kind: "local",
		sizeBytes: 100,
		usedBytes: 40,
		freeBytes: 60,
		usedPercent: 40,
	},
];

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	now = 1_800_000_000_000;
	active = true;
	running = false;
	started = [];
	stopped = 0;
	asked = [];
	askedOf = [];
	store = new DiskStore(db, () => now);
});
afterEach(() => db.$client.close());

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

async function scan(
	root: string,
	tree: DiskNode,
	complete = true,
	box = "local",
): Promise<number> {
	now += 1000;
	const id = store.begin(box, root, "local");
	const result: DiskScanResult = {
		root,
		fsType: "ext4",
		device: "d",
		total: { disk: tree.disk, size: tree.size },
		files: 3,
		dirs: 2,
		unreadable: 1,
		skipped: ["/home"],
		complete,
		tree,
	};
	await store.finish(id, result);
	return id;
}

const ctx = (over: Partial<Context> = {}): Context =>
	({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {
			disk: {
				store,
				service: {
					assertKnown: (box: string) => {
						if (box !== "local" && box !== BOX)
							throw new NeoError("NOT_FOUND", "There is no such box");
					},
					filesystems: async (box: string) =>
						box === BOX ? [{ ...FS[0], mount: "/theirs" }] : FS,
					status: async (box: string) => ({
						running: running ? { id: "abcdefghijkl" } : null,
						others: [],
						box: box === BOX ? { state: "away", asOf: 5 } : null,
						roots: [{ root: "/", kind: "local", last: null }],
					}),
					startScan: async (input: { root?: string }) => {
						if (running)
							throw new NeoError("CONFLICT", "A scan is already running");
						started.push(input);
						running = true;
						return { jobId: "abcdefghijkl" };
					},
					stopScan: async (box: string) => {
						stoppedOf = box;
						if (!running) throw new NeoError("NOT_FOUND", "No scan is running");
						stopped += 1;
						running = false;
					},
				},
				owners: {
					of: async (box: string, paths: string[]) => {
						asked.push(paths);
						askedOf.push(box);
						return Object.fromEntries(
							paths.map((p) => [
								p,
								p.startsWith("/srv/stacks/gluetun")
									? [
											{
												kind: "container",
												container: "jd",
												stack: "gluetun",
												link: "/docker/gluetun/storage",
											},
										]
									: [],
							]),
						);
					},
				},
			},
		},
		deps: {
			db,
			clock: () => now,
			auth: { isActive: () => active },
			config: { features: [] },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const caller = (over: Partial<Context> = {}) =>
	appRouter.createCaller(ctx(over));

const audits = () =>
	db.$client
		.prepare("select action, target, actor, detail from audit order by id")
		.all() as {
		action: string;
		target: string | null;
		actor: string | null;
		detail: string | null;
	}[];

const TREE = folder("/srv", [
	folder("stacks", [
		folder("gluetun", [leaf("movie", 800), leaf("sub", 100)]),
		leaf("other", 50),
	]),
	leaf("loose", 10),
]);

describe("access", () => {
	test("every call is refused without a session, and nothing starts or is audited", async () => {
		const anon = caller({ session: null } as never);
		const calls: Array<() => Promise<unknown>> = [
			() => anon.disk.filesystems(),
			() => anon.disk.latest({ root: "/" }),
			() => anon.disk.history({ root: "/" }),
			() => anon.disk.node({ scanId: 1, path: "/" }),
			() =>
				anon.disk.compare({ root: "/", fromScanId: 1, toScanId: 2, path: "/" }),
			() => anon.disk.owners({ paths: ["/"] }),
			() => anon.disk.scan.start({}),
			() => anon.disk.scan.stop(),
			() => anon.disk.scan.status(),
		];
		for (const call of calls)
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(started).toEqual([]);
		expect(audits()).toEqual([]);
	});

	test("without the Disk service the router answers NOT_FOUND", async () => {
		const c = caller({ services: {} } as never);
		await expect(c.disk.filesystems()).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("reading", () => {
	test("filesystems and the status of the scan", async () => {
		expect(await caller().disk.filesystems()).toEqual(FS);
		expect(await caller().disk.scan.status()).toMatchObject({
			running: null,
			roots: [{ root: "/" }],
		});
	});

	test("latest is the newest scan with a tree, without the tree; null when there is none", async () => {
		expect(await caller().disk.latest({ root: "/srv" })).toBeNull();
		await scan("/srv", TREE, false);
		const id = await scan("/srv", TREE);
		const latest = await caller().disk.latest({ root: "/srv" });
		expect(latest).toMatchObject({
			id,
			root: "/srv",
			state: "done",
			totalDisk: TREE.disk,
			files: 3,
			dirs: 2,
			unreadable: 1,
			skipped: ["/home"],
			error: null,
		});
		expect(latest).not.toHaveProperty("tree");
	});

	test("history lists the scans with a tree, newest first", async () => {
		const a = await scan("/srv", TREE);
		const b = await scan("/srv", TREE, false);
		const history = await caller().disk.history({ root: "/srv" });
		expect(history.map((h) => [h.id, h.state])).toEqual([
			[b, "incomplete"],
			[a, "done"],
		]);
		expect(await caller().disk.history({ root: "/nope" })).toEqual([]);
	});

	test("node gives the folder one level down for the page's drill-down", async () => {
		const id = await scan("/srv", TREE);
		const out = await caller().disk.node({ scanId: id, path: "/srv/stacks" });
		expect(out.scan).toMatchObject({ id, root: "/srv" });
		expect(out.node.name).toBe("stacks");
		expect(out.node.children?.map((c) => c.name)).toEqual(["gluetun", "other"]);
		expect(out.node.children?.every((c) => c.children === undefined)).toBe(
			true,
		);
		expect(
			(await caller().disk.node({ scanId: id, path: "/srv" })).node.name,
		).toBe("/srv");
	});

	test("node with a depth gives that many levels for the sunburst, and a depth outside 1..4 is refused", async () => {
		const id = await scan("/srv", TREE);
		const out = await caller().disk.node({
			scanId: id,
			path: "/srv",
			depth: 2,
		});
		expect(out.node.children?.some((c) => (c.children?.length ?? 0) > 0)).toBe(
			true,
		);
		await expect(
			caller().disk.node({ scanId: id, path: "/srv", depth: 5 }),
		).rejects.toThrow();
		await expect(
			caller().disk.node({ scanId: id, path: "/srv", depth: 0 }),
		).rejects.toThrow();
	});

	test("node: an unknown scan, a scan with no tree and a path that is not in it are NOT_FOUND", async () => {
		const id = await scan("/srv", TREE);
		const failed = store.begin("local", "/srv", "local");
		store.fail(failed, "no");
		await expect(
			caller().disk.node({ scanId: 999, path: "/srv" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			caller().disk.node({ scanId: failed, path: "/srv" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			caller().disk.node({ scanId: id, path: "/srv/nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			caller().disk.node({ scanId: id, path: "/etc" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("compare: what changed under a path between two scans of a root", async () => {
		const a = await scan("/srv", TREE);
		const b = await scan(
			"/srv",
			folder("/srv", [
				folder("stacks", [
					folder("gluetun", [leaf("movie", 1800), leaf("sub", 100)]),
					leaf("other", 50),
				]),
				leaf("loose", 10),
				leaf("new", 7),
			]),
		);
		const out = await caller().disk.compare({
			root: "/srv",
			fromScanId: a,
			toScanId: b,
			path: "/srv",
		});
		expect(out).toEqual([
			{
				path: "/srv/stacks",
				name: "stacks",
				before: 950,
				after: 1950,
				delta: 1000,
				status: "changed",
			},
			{
				path: "/srv/new",
				name: "new",
				before: 0,
				after: 7,
				delta: 7,
				status: "added",
			},
		]);
	});

	test("compare: an unknown scan is NOT_FOUND, a scan of another root is INVALID, and two scans of one id compare to nothing", async () => {
		const a = await scan("/srv", TREE);
		const other = await scan("/", folder("/", [leaf("x", 1)]));
		await expect(
			caller().disk.compare({
				root: "/srv",
				fromScanId: a,
				toScanId: 404,
				path: "/srv",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			caller().disk.compare({
				root: "/srv",
				fromScanId: a,
				toScanId: other,
				path: "/srv",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(
			await caller().disk.compare({
				root: "/srv",
				fromScanId: a,
				toScanId: a,
				path: "/srv",
			}),
		).toEqual([]);
	});

	test("owners answer for every path asked, and the input is bounded", async () => {
		const out = await caller().disk.owners({
			paths: ["/srv/stacks/gluetun/movie", "/etc"],
		});
		expect(out["/srv/stacks/gluetun/movie"]).toEqual([
			{
				kind: "container",
				container: "jd",
				stack: "gluetun",
				link: "/docker/gluetun/storage",
			},
		]);
		expect(out["/etc"]).toEqual([]);
		expect(asked).toEqual([["/srv/stacks/gluetun/movie", "/etc"]]);
		await expect(caller().disk.owners({ paths: [] })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(
			caller().disk.owners({
				paths: Array.from({ length: 101 }, (_, i) => `/p${i}`),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller().disk.owners({ paths: ["../etc"] }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("starting and stopping", () => {
	test("start without a root scans every local file system, and is audited", async () => {
		expect(await caller().disk.scan.start({})).toEqual({
			jobId: "abcdefghijkl",
		});
		expect(started).toEqual([{}]);
		expect(audits()).toEqual([
			expect.objectContaining({
				action: "disk.scan.start",
				target: "all",
				actor: "owner-1",
			}),
		]);
		expect(JSON.parse(audits()[0]?.detail ?? "{}")).toEqual({
			job: "abcdefghijkl",
		});
	});

	test("start with a root names it in the audit row", async () => {
		await caller().disk.scan.start({ root: "/mnt/neo/media" });
		expect(started).toEqual([{ root: "/mnt/neo/media" }]);
		expect(audits()[0]).toMatchObject({
			action: "disk.scan.start",
			target: "/mnt/neo/media",
		});
	});

	test("start while a scan runs is CONFLICT and writes no audit row", async () => {
		await caller().disk.scan.start({});
		await expect(caller().disk.scan.start({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(audits()).toHaveLength(1);
	});

	test("stop ends it and is audited; with none it is NOT_FOUND", async () => {
		await expect(caller().disk.scan.stop()).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await caller().disk.scan.start({});
		await caller().disk.scan.stop();
		expect(stopped).toBe(1);
		expect(audits().map((a) => a.action)).toEqual([
			"disk.scan.start",
			"disk.scan.stop",
		]);
	});

	test("a hostile root is refused before anything starts", async () => {
		for (const root of ["../etc", "relative", "/a/../b", "/a//b"])
			await expect(caller().disk.scan.start({ root })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		expect(started).toEqual([]);
		expect(audits()).toEqual([]);
	});
});

describe("a second box", () => {
	test("every question goes to the computer that is named, and to this server without a name", async () => {
		const mine = await scan("/", folder("/", [leaf("mine", 1)]));
		const theirs = await scan("/", folder("/", [leaf("b", 2)]), true, BOX);
		const c = caller();
		expect((await c.disk.filesystems({ box: BOX }))[0]?.mount).toBe("/theirs");
		expect(await c.disk.filesystems()).toEqual(FS);
		expect(await c.disk.filesystems({ box: "local" })).toEqual(FS);
		expect((await c.disk.latest({ root: "/" }))?.id).toBe(mine);
		expect((await c.disk.latest({ box: BOX, root: "/" }))?.id).toBe(theirs);
		expect((await c.disk.history({ root: "/" })).map((h) => h.id)).toEqual([
			mine,
		]);
		expect(
			(await c.disk.history({ box: BOX, root: "/" })).map((h) => h.id),
		).toEqual([theirs]);
		await c.disk.owners({ box: BOX, paths: ["/srv"] });
		await c.disk.owners({ paths: ["/srv"] });
		expect(askedOf).toEqual([BOX, "local"]);
		expect((await c.disk.scan.status({ box: BOX })).box).toEqual({
			state: "away",
			asOf: 5,
		});
		expect((await c.disk.scan.status()).box).toBeNull();
	});

	test("a scan is started and stopped on the box that is named, and the audit says which", async () => {
		const c = caller();
		await c.disk.scan.start({ box: BOX, root: "/" });
		await c.disk.scan.stop({ box: BOX });
		expect(started).toEqual([{ box: BOX, root: "/" }]);
		expect(stoppedOf).toBe(BOX);
		expect(audits().map((a) => [a.action, a.target])).toEqual([
			["disk.scan.start", "/"],
			["disk.scan.stop", "all"],
		]);
		for (const row of audits()) expect(row.detail).toContain(BOX);
		await expect(
			c.disk.scan.start({ box: "box-ffffffff" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.disk.scan.stop({ box: "box-ffffffff" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a token that may only look cannot start or stop a scan, of no computer", () => {
		for (const name of ["disk.scan.start", "disk.scan.stop"]) {
			expect(LOOKING.has(name)).toBe(false);
		}
		expect(LOOKING.has("disk.scan.status")).toBe(true);
	});

	test("a box there is not is NOT_FOUND, and what is no box is refused", async () => {
		const box = "box-ffffffff";
		const c = caller();
		for (const call of [
			() => c.disk.filesystems({ box }),
			() => c.disk.latest({ box, root: "/" }),
			() => c.disk.history({ box, root: "/" }),
			() => c.disk.owners({ box, paths: ["/"] }),
			() => c.disk.scan.status({ box }),
		])
			await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(c.disk.filesystems({ box: "../x" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});

	test("two scans of `/` are compared only when they are of one computer", async () => {
		const mine = await scan("/", folder("/", [leaf("a", 1)]));
		const one = await scan("/", folder("/", [leaf("b", 2)]), true, BOX);
		const two = await scan("/", folder("/", [leaf("b", 9)]), true, BOX);
		const ask = (fromScanId: number, toScanId: number, box?: string) =>
			caller().disk.compare({
				...(box ? { box } : {}),
				root: "/",
				path: "/",
				fromScanId,
				toScanId,
			});
		expect((await ask(one, two)).map((d) => d.delta)).toEqual([7]);
		expect(await ask(one, two, BOX)).toHaveLength(1);
		await expect(ask(mine, two)).rejects.toMatchObject({
			message: /one computer/,
		});
		await expect(ask(one, two, "local")).rejects.toMatchObject({
			message: /one computer/,
		});
	});

	test("nothing that works on a drive or a data disk takes a box", () => {
		const procedures = (
			appRouter as unknown as {
				_def: {
					procedures: Record<string, { _def: { inputs: unknown[] } }>;
				};
			}
		)._def.procedures;
		const names = Object.keys(procedures).filter((name) =>
			/^disk\.(drive|data|systemMove)\./.test(name),
		);
		expect(names.length).toBeGreaterThan(10);
		// refused, and the field itself is one of the reasons
		const refusesBox = (schema: z.ZodType) => {
			const parsed = schema.safeParse({ box: BOX });
			return (
				!parsed.success && JSON.stringify(parsed.error.issues).includes('"box"')
			);
		};
		const taking = names.filter((name) =>
			(procedures[name]?._def.inputs ?? [])
				// a union says first that its `mode` is missing: each of its forms is asked
				.flatMap(
					(input) => (input as { options?: unknown[] }).options ?? [input],
				)
				.some((schema) => !refusesBox(schema as z.ZodType)),
		);
		expect(taking).toEqual([]);
	});
});
