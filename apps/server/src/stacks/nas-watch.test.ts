import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { createNasGate } from "./nas.js";
import { type FakeNas, fakeNas } from "./nas-test-support.js";
import {
	countContainers,
	NasWanted,
	NasWatch,
	type WatchHost,
} from "./nas-watch.js";
import {
	type StackStorageDep,
	type StorageGate,
	StorageGates,
} from "./storage-gate.js";

let db: Db;
let nas: FakeNas;
let gates: StorageGates;
let wanted: NasWanted;
let now = 1_000_000;
let running: Record<string, { total: number; running: number }>;
let busy: Set<string>;
let started: string[];
let deps: Record<string, StackStorageDep[]>;
let watch: NasWatch;

const nasDep = (share: string): StackStorageDep => ({ kind: "nas", share });

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	nas = fakeNas([{ name: "nas" }, { name: "other" }]);
	gates = new StorageGates();
	gates.register("nas", createNasGate(nas));
	wanted = new NasWanted(db, () => now);
	running = { id1: { total: 1, running: 1 } };
	busy = new Set();
	started = [];
	deps = { id1: [nasDep("nas")] };
	const host: WatchHost = {
		stacks: () => Object.keys(running).map((id) => ({ id, name: `s-${id}` })),
		depsOf: async (id) => deps[id] ?? [],
		containers: async (name) =>
			running[name.slice(2)] ?? { total: 0, running: 0 },
		busy: (name) => busy.has(name),
		up: async (name) => {
			started.push(name);
		},
	};
	watch = new NasWatch({
		gates,
		wanted,
		host,
		clock: () => now,
		retryMs: 120_000,
	});
});
afterEach(() => {
	watch.stop();
	db.$client.close();
});

describe("NasWatch", () => {
	test("a stack seen running on a share is wanted; when the share fails it is flagged and its containers are left alone", async () => {
		await watch.tick();
		expect(wanted.has("id1")).toBe(true);
		expect(watch.attention()).toEqual([]);
		nas.set("nas", "stalled");
		await watch.tick();
		expect(watch.attention()).toMatchObject([
			{
				id: "stack-nas-stalled:s-id1",
				title: "s-id1 uses NAS nas, which is not answering",
				// the Storage tab of the stack, where its NAS folders are (G3 I-1)
				href: "/docker/s-id1/storage",
			},
		]);
		expect(started).toEqual([]);
		expect(watch.isWaiting("id1")).toBe(false);
	});

	test("a wanted stack that is not running waits while the share is down and is started once when it is back", async () => {
		await watch.tick();
		running.id1 = { total: 1, running: 0 };
		nas.set("nas", "unmounted");
		await watch.tick();
		expect(watch.isWaiting("id1")).toBe(true);
		expect(started).toEqual([]);
		nas.set("nas", "mounted");
		await watch.tick();
		expect(started).toEqual(["s-id1"]);
		expect(watch.isWaiting("id1")).toBe(false);
		// still not running a moment later: not started again before the pause is over
		await watch.tick();
		expect(started).toEqual(["s-id1"]);
		now += 121_000;
		await watch.tick();
		expect(started).toEqual(["s-id1", "s-id1"]);
	});

	test("a stack the owner stopped is never started, also after the share comes back", async () => {
		await watch.tick();
		wanted.clear("id1");
		running.id1 = { total: 1, running: 0 };
		nas.set("nas", "unmounted");
		await watch.tick();
		expect(watch.isWaiting("id1")).toBe(false);
		nas.set("nas", "mounted");
		await watch.tick();
		expect(started).toEqual([]);
	});

	test("a stack that is still running while the owner's stop is under way is not wanted again", async () => {
		await watch.tick();
		// the owner stops it: the mark goes at once, the container needs seconds to end (docker waits 10 s for a SIGTERM)
		wanted.clear("id1");
		busy.add("s-id1");
		await watch.tick();
		expect(wanted.has("id1")).toBe(false);
		// the stop is over
		busy.clear();
		running.id1 = { total: 1, running: 0 };
		await watch.tick();
		expect(started).toEqual([]);
		expect(wanted.has("id1")).toBe(false);
	});

	test("the late word of a deploy does not want a stack the owner stopped after it", () => {
		wanted.deployed("id1", 3);
		expect(wanted.has("id1")).toBe(true);
		// the stop: the newest revision then is 3, and the word of revision 2 or 3 may still be on its way
		wanted.stopped("id1", 3);
		wanted.deployed("id1", 2);
		wanted.deployed("id1", 3);
		expect(wanted.has("id1")).toBe(false);
		// a deploy asked for after the stop is the owner wanting it again
		wanted.deployed("id1", 4);
		expect(wanted.has("id1")).toBe(true);
	});

	test("a refused start remembers that the owner wants the stack, also after a restart of neod", async () => {
		running.id1 = { total: 1, running: 0 };
		nas.set("nas", "unmounted");
		watch.refused("id1", {
			dep: nasDep("nas"),
			message: "nas-down: nas is not mounted; the stack starts when it is back",
		});
		expect(watch.isWaiting("id1")).toBe(true);
		expect(new NasWanted(db, () => now).has("id1")).toBe(true);
		const again = new NasWatch({
			gates,
			wanted: new NasWanted(db, () => now),
			clock: () => now,
			host: {
				stacks: () => [{ id: "id1", name: "s-id1" }],
				depsOf: async () => [nasDep("nas")],
				containers: async () => ({ total: 1, running: 0 }),
				busy: () => false,
				up: async (name) => {
					started.push(name);
				},
			},
		});
		await again.tick();
		expect(started).toEqual([]);
		nas.set("nas", "mounted");
		await again.tick();
		expect(started).toEqual(["s-id1"]);
	});

	test("a stack that is busy is left alone and a stack without storage dependencies is ignored", async () => {
		await watch.tick();
		running.id1 = { total: 1, running: 0 };
		busy.add("s-id1");
		await watch.tick();
		expect(started).toEqual([]);
		busy.clear();
		deps.id1 = [];
		await watch.tick();
		expect(started).toEqual([]);
	});

	test("the watch only looks: a share the owner unmounted is not mounted again", async () => {
		nas.set("nas", "unmounted");
		await watch.tick();
		expect(nas.ensured).toEqual([]);
	});

	test("a share that turns mounted starts the waiting stack without waiting for the next poll", async () => {
		await watch.tick();
		running.id1 = { total: 1, running: 0 };
		nas.set("nas", "unmounted");
		await watch.tick();
		watch.start();
		nas.set("nas", "mounted");
		await new Promise((r) => setTimeout(r, 20));
		expect(started).toEqual(["s-id1"]);
	});

	test("a second registered gate blocks and its onReady starts the waiting stack", async () => {
		let ready = false;
		const listeners = new Set<(d: StackStorageDep) => void>();
		const block: StorageGate = {
			depsOf: (paths) =>
				paths.some((p) => p.startsWith("/mnt/block/"))
					? [{ kind: "block" }]
					: [],
			ready: async () =>
				ready
					? { ok: true, message: null }
					: { ok: false, message: "nas-down: block storage is not attached" },
			onReady: (l) => {
				listeners.add(l);
				return () => listeners.delete(l);
			},
		};
		gates.register("block", block);
		expect(gates.depsOf(["/mnt/block/x", "/mnt/neo/nas/y"])).toEqual([
			{ kind: "nas", share: "nas" },
			{ kind: "block" },
		]);
		deps.id1 = [{ kind: "block" }];
		await watch.tick();
		running.id1 = { total: 1, running: 0 };
		await watch.tick();
		expect(watch.isWaiting("id1")).toBe(true);
		watch.start();
		ready = true;
		for (const l of listeners) l({ kind: "block" });
		await new Promise((r) => setTimeout(r, 20));
		expect(started).toEqual(["s-id1"]);
	});
});

describe("StorageGates", () => {
	test("firstNotReady returns the first dependency that is not ready and a gate that throws counts as not ready", async () => {
		const d = [nasDep("nas"), nasDep("other")];
		expect(await gates.firstNotReady(d)).toBeNull();
		nas.set("other", "failed");
		expect(await gates.firstNotReady(d)).toMatchObject({
			dep: nasDep("other"),
		});
		gates.register("nas", {
			depsOf: () => [],
			ready: async () => {
				throw new Error("boom");
			},
			onReady: () => () => {},
		});
		expect(await gates.firstNotReady([nasDep("nas")])).toEqual({
			dep: nasDep("nas"),
			message: "boom",
		});
		expect(await gates.firstNotReady([{ kind: "block" }])).toMatchObject({
			dep: { kind: "block" },
		});
	});
});

describe("the containers of a stack", () => {
	test("one that restarts or is paused counts as running: it holds its folders", () => {
		const states = ["running", "restarting", "paused", "exited", "created"];
		expect(countContainers(states.map((state) => ({ state })))).toEqual({
			total: 5,
			running: 3,
		});
	});
});

describe("a stop the owner makes while the watch looks", () => {
	/** A call that waits until it is let go. */
	const held = () => {
		let go = () => {};
		const wait = new Promise<void>((resolve) => {
			go = resolve;
		});
		return { wait, go: () => go() };
	};

	test.each([
		["the containers", "containers"],
		["the storage", "ready"],
		["whether the storage is gone", "lost"],
	] as const)("stays, also while the watch asks for %s", async (_, slow) => {
		const gate = held();
		let asked = false;
		const wait = async (what: string) => {
			if (what !== slow) return;
			asked = true;
			await gate.wait;
		};
		const stopped: string[] = [];
		gates.register("block", {
			depsOf: () => [],
			ready: async () => {
				await wait("ready");
				return { ok: true, message: null };
			},
			lost: async () => {
				await wait("lost");
				return "The disk Films is not connected";
			},
			onReady: () => () => {},
		});
		const watching = new NasWatch({
			gates,
			wanted,
			clock: () => now,
			host: {
				stacks: () => [{ id: "id1", name: "s-id1" }],
				depsOf: async () => [{ kind: "block", slot: "disk1" }],
				containers: async () => {
					await wait("containers");
					return { total: 1, running: 1 };
				},
				busy: () => false,
				up: async (name) => {
					started.push(name);
				},
				stop: async (name) => {
					stopped.push(name);
				},
			},
		});
		wanted.mark("id1");
		const pass = watching.tick();
		await vi.waitFor(() => expect(asked).toBe(true));
		wanted.stopped("id1", 1);
		gate.go();
		await pass;
		expect(wanted.has("id1")).toBe(false);
		expect(stopped).toEqual([]);
	});
});

describe("NasWatch and a data disk", () => {
	/** A disk that is there, gone, or back and not yet for long enough. */
	let disk: "ready" | "gone" | "back";
	let stopped: string[];
	let watching: NasWatch;
	const block: StorageGate = {
		depsOf: () => [],
		ready: async () =>
			disk === "ready"
				? { ok: true, message: null }
				: { ok: false, message: "The disk Films is not connected" },
		lost: async () =>
			disk === "gone" ? "The disk Films is not connected" : null,
		newer: async (_dep, since) => setUpAt > since,
		onReady: () => () => {},
	};
	/** When the disk that is at the place now was set up. */
	let setUpAt: number;
	let logged: string[];
	/** The stack's data is on the very disk that is at the place now. */
	let same: boolean;

	beforeEach(() => {
		disk = "ready";
		same = false;
		setUpAt = 0;
		logged = [];
		stopped = [];
		gates.register("block", block);
		deps.id1 = [{ kind: "block", slot: "disk1" }];
		watching = new NasWatch({
			gates,
			wanted,
			clock: () => now,
			log: (line) => logged.push(line),
			host: {
				stacks: () => [{ id: "id1", name: "s-id1" }],
				depsOf: async (id) => deps[id] ?? [],
				containers: async () => running.id1 ?? { total: 0, running: 0 },
				busy: (name) => busy.has(name),
				sameDisk: () => same,
				up: async (name) => {
					started.push(name);
				},
				stop: async (name) => {
					stopped.push(name);
					running.id1 = { total: 1, running: 0 };
				},
			},
		});
	});

	test("a running stack is stopped when its disk goes, waits, and is started when the disk is back", async () => {
		await watching.tick();
		expect(stopped).toEqual([]);
		disk = "gone";
		await watching.tick();
		expect(stopped).toEqual(["s-id1"]);
		expect(wanted.has("id1")).toBe(true);
		expect(watching.waitingFor("id1")).toBe("block");
		await watching.tick();
		expect(stopped).toEqual(["s-id1"]);
		// back, and not for long enough: still waiting
		disk = "back";
		await watching.tick();
		expect(started).toEqual([]);
		expect(watching.waitingFor("id1")).toBe("block");
		disk = "ready";
		await watching.tick();
		expect(started).toEqual(["s-id1"]);
		expect(watching.waitingFor("id1")).toBeNull();
		expect(watching.attention()).toEqual([]);
	});

	test("another disk at the place of the one it ran on: it is not started there unasked", async () => {
		await watching.tick();
		disk = "gone";
		await watching.tick();
		// the broken disk was taken off the list and a new one got its place
		now += 60_000;
		setUpAt = now;
		disk = "ready";
		await watching.tick();
		await watching.tick();
		expect(started).toEqual([]);
		expect(wanted.has("id1")).toBe(false);
		expect(watching.waitingFor("id1")).toBeNull();
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain("s-id1 was not started");
		// the owner starts it there: from then on it comes back with that disk
		now += 1000;
		running.id1 = { total: 1, running: 1 };
		await watching.tick();
		disk = "gone";
		await watching.tick();
		disk = "ready";
		await watching.tick();
		expect(started).toEqual(["s-id1"]);
	});

	test("the disk it ran on was forgotten and set up again: it is started", async () => {
		await watching.tick();
		disk = "gone";
		await watching.tick();
		now += 60_000;
		setUpAt = now;
		disk = "ready";
		same = true;
		await watching.tick();
		expect(started).toEqual(["s-id1"]);
		expect(logged).toEqual([]);
	});

	test("the owner stopped it: it stays off, also on the disk it ran on", async () => {
		await watching.tick();
		wanted.stopped("id1", 1);
		running.id1 = { total: 1, running: 0 };
		now += 60_000;
		setUpAt = now;
		same = true;
		await watching.tick();
		expect(started).toEqual([]);
	});

	test("one that has long been wanted and was given a folder on a new disk comes back with that disk", async () => {
		await watching.tick();
		now += 60_000;
		setUpAt = now;
		now += 1000;
		await watching.tick();
		disk = "gone";
		await watching.tick();
		disk = "ready";
		await watching.tick();
		expect(started).toEqual(["s-id1"]);
		expect(logged).toEqual([]);
	});

	test("a disk that only just came back stops nothing", async () => {
		disk = "back";
		await watching.tick();
		expect(stopped).toEqual([]);
		// and says nothing about a NAS
		expect(watching.attention()).toEqual([]);
	});

	test("a stop that did not work is tried again", async () => {
		const failing = new NasWatch({
			gates,
			wanted,
			clock: () => now,
			onError: () => {},
			host: {
				stacks: () => [{ id: "id1", name: "s-id1" }],
				depsOf: async () => deps.id1 ?? [],
				containers: async () => ({ total: 1, running: 1 }),
				busy: () => false,
				up: async () => {},
				stop: async (name) => {
					stopped.push(name);
					throw new Error("busy");
				},
			},
		});
		disk = "gone";
		await failing.tick();
		await failing.tick();
		expect(stopped).toEqual(["s-id1", "s-id1"]);
	});
});
