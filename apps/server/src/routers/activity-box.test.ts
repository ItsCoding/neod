import type { AddressInfo } from "node:net";
import { createHost } from "@neo/host";
import { type FeatureId, PRESET } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { appOfProcedure } from "../access/map.js";
import { writePolicy } from "../access/policy.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { MOCK_BOX_ID } from "../boxes/mock.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appRouter } from "./index.js";

// `activity.*` with a second box: the whole app on the mock host with the mock box (the real agent behind it), so that what
// is asked about one computer comes from that computer and from its tables.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const BOX = MOCK_BOX_ID;
const NOBODY = "box-0000dead";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	o: { features?: FeatureId[]; second?: boolean } = {},
): Promise<{
	app: FastifyInstance;
	db: ReturnType<typeof openDb>;
	cookie: string;
	csrf: string;
	auth: ReturnType<typeof createAuth>;
}> {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => Date.now() });
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => Date.now(),
		dataKey: Buffer.alloc(32, 7),
		...(o.second === false
			? {}
			: { boxes: { mock: { entry: "unused" }, release: "1.0.0" } }),
		config: {
			origins: [ORIGIN],
			features: o.features ?? ["home", "activity", "settings"],
			version: "1.0.0",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await app.ready();
	await auth.setupWithToken(issueSetupToken(db, Date.now()), PASSWORD);
	const res = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	expect(res.statusCode).toBe(200);
	const cookie = sessionCookieOf(res.headers["set-cookie"]) as string;
	const csrf = res.json().result.data.csrfToken as string;
	return { app, db, cookie, csrf, auth };
}

type Harness = Awaited<ReturnType<typeof setup>>;

const query = (h: Harness, path: string, input?: unknown) =>
	h.app.inject({
		url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
		headers: { cookie: h.cookie },
	});

const data = async (h: Harness, path: string, input?: unknown) => {
	const res = await query(h, path, input);
	expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
	return res.json().result.data;
};

/** Waits for the first reading of the box and the first round of this server. */
const heard = (h: Harness) =>
	vi.waitFor(
		async () => {
			const boxes = await data(h, "activity.boxes");
			expect(boxes).toHaveLength(2);
			for (const box of boxes) expect(box.lastAt).not.toBeNull();
			return boxes;
		},
		{ timeout: 10_000, interval: 50 },
	);

const containers = (snapshot: { rows: { kind: string; key: string }[] }) =>
	snapshot.rows.filter((r) => r.kind === "container").map((r) => r.key);

/** Every read of the router, as the panel asks it about `box`. */
const reads = (box: string): [string, unknown][] => [
	["activity.snapshot", { box }],
	["activity.history", { box, kind: "host", key: "host", range: "1h" }],
	["activity.series", { box, kind: "unit", range: "1h" }],
	["activity.system", { box }],
	["activity.events", { box }],
	["activity.hardware.series", { box, names: ["gpu.busy"], range: "1h" }],
	["activity.hardware.facts", { box }],
];

describe("activity with a second box", () => {
	test("boxes lists this server first, then the box, both live", async () => {
		const h = await setup();
		const boxes = await heard(h);
		expect(boxes).toEqual([
			expect.objectContaining({ box: "local", state: "live", since: null }),
			expect.objectContaining({
				box: BOX,
				name: "box-2",
				color: "teal",
				state: "live",
				since: null,
			}),
		]);
	});

	test("with one computer there is one entry, and the other calls answer as they did", async () => {
		const h = await setup({ second: false });
		const boxes = await data(h, "activity.boxes");
		expect(boxes).toEqual([
			expect.objectContaining({ box: "local", state: "live", since: null }),
		]);
		for (const [path, input] of reads("local"))
			expect((await query(h, path, input)).statusCode, path).toBe(200);
		for (const path of [
			"activity.snapshot",
			"activity.system",
			"activity.hardware.facts",
		])
			expect((await query(h, path)).statusCode, path).toBe(200);
	});

	test("every read answers for the box, from the box", async () => {
		const h = await setup();
		await heard(h);
		for (const [path, input] of reads(BOX))
			expect((await query(h, path, input)).statusCode, path).toBe(200);
		const theirs = await data(h, "activity.snapshot", { box: BOX });
		expect(theirs.sources.docker.ok).toBe(true);
		expect(await data(h, "activity.events", { box: BOX })).toEqual([]);
		const system = await data(h, "activity.system", { box: BOX });
		expect(system.disks.length).toBeGreaterThan(0);
		const facts = await data(h, "activity.hardware.facts", { box: BOX });
		expect(facts.threadCount).toBeGreaterThan(0);
	});

	test("saved history is read from the box's own tables", async () => {
		const h = await setup();
		const at = Date.now() - 60_000;
		h.db.$client
			.prepare(
				"insert into activity_box_sample (box, ts, tier, kind, key, cpu_pct) values (?, ?, 'm1', 'unit', 'only-there.service', 7)",
			)
			.run(BOX, at);
		h.db.$client
			.prepare(
				"insert into activity_box_metric (box, series, tier, at, value) values (?, 'gpu.busy', 'm1', ?, 33)",
			)
			.run(BOX, at);
		const history = { kind: "unit", key: "only-there.service", range: "1h" };
		expect(
			await data(h, "activity.history", { ...history, box: BOX }),
		).toMatchObject([{ at, cpuPct: 7 }]);
		expect(await data(h, "activity.history", history)).toEqual([]);
		const series = { names: ["gpu.busy"], range: "1h" };
		expect(
			await data(h, "activity.hardware.series", { ...series, box: BOX }),
		).toEqual([{ name: "gpu.busy", points: [{ at, value: 33 }] }]);
		expect(await data(h, "activity.hardware.series", series)).toEqual([
			{ name: "gpu.busy", points: [] },
		]);
	});

	test("a box there is not answers NOT_FOUND, and a box id that is none is refused", async () => {
		const h = await setup();
		for (const [path, input] of reads(NOBODY)) {
			const res = await query(h, path, input);
			expect(res.json().error?.data?.code, path).toBe("NOT_FOUND");
		}
		for (const [path, input] of reads("../etc")) {
			const res = await query(h, path, input);
			expect(res.statusCode, path).toBe(400);
		}
	});

	test("with the feature off there are no boxes either", async () => {
		const h = await setup({ features: ["home", "settings"] });
		for (const path of ["activity.boxes", "activity.snapshot"]) {
			const res = await query(h, path, { box: BOX });
			expect(res.json().error?.data?.code, path).toBe("NOT_FOUND");
		}
	});

	test("the Activity row of the network access decides about the box too", () => {
		for (const path of [
			"activity.boxes",
			"activity.glance",
			...reads(BOX).map(([path]) => path),
			"activity.live",
			"activity.hardware.live",
		])
			expect(appOfProcedure(path), path).toBe("activity");
	});

	test("glance gives each computer's newest numbers, and reads nothing for it", async () => {
		const h = await setup();
		await heard(h);
		const glance = await data(h, "activity.glance");
		expect(glance.map((g: { box: string }) => g.box)).toEqual(["local", BOX]);
		for (const computer of glance) {
			expect(computer.state).toBe("live");
			expect(computer.values.cpuPct).toBeGreaterThanOrEqual(0);
			expect(computer.values.memTotalBytes).toBeGreaterThan(0);
			expect(computer.values.memUsedBytes).toBeGreaterThan(0);
			expect(computer.values.tempC).toBeGreaterThan(0);
			expect(computer.values.disk.totalBytes).toBeGreaterThan(
				computer.values.disk.usedBytes,
			);
		}
		// the answer is the same round again: asking did not read a computer
		expect(await data(h, "activity.glance")).toEqual(glance);
	});

	test("glance with one computer is that computer", async () => {
		const h = await setup({ second: false });
		await vi.waitFor(async () => {
			const glance = await data(h, "activity.glance");
			expect(glance).toHaveLength(1);
			expect(glance[0].values).not.toBeNull();
		});
	});

	/** A WebSocket of the signed-in panel, with what each subscription id has sent. */
	async function socket(h: Harness) {
		await h.app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = h.app.server.address() as AddressInfo;
		const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, {
			headers: { cookie: h.cookie, origin: ORIGIN },
		});
		const got = new Map<number, Record<string, unknown>[]>();
		const ends = new Map<number, string>();
		ws.on("message", (raw) => {
			const message = JSON.parse(String(raw)) as {
				id: number;
				result?: { type?: string; data?: Record<string, unknown> };
				error?: { message: string; data?: { neoCode?: string } };
			};
			if (message.error)
				ends.set(
					message.id,
					`${message.error.data?.neoCode}: ${message.error.message}`,
				);
			if (message.result?.type !== "data" || !message.result.data) return;
			got.set(message.id, [
				...(got.get(message.id) ?? []),
				message.result.data,
			]);
		});
		await new Promise((resolve) => ws.on("open", resolve));
		cleanup.push(() => {
			ws.terminate();
		});
		const subscribe = (id: number, path: string, input?: unknown) =>
			ws.send(
				JSON.stringify({
					id,
					method: "subscription",
					params: { path, ...(input ? { input } : {}) },
				}),
			);
		return {
			subscribe,
			of: (id: number) => got.get(id) ?? [],
			/** The error a subscription ended with. */
			ended: (id: number) => ends.get(id),
		};
	}

	interface Snapshot {
		rows: { kind: string; key: string }[];
	}
	const rounds = (messages: Record<string, unknown>[]) =>
		messages
			.map((m) => (m.kind === "delta" ? m.snapshot : m.latest) as Snapshot)
			.filter((s) => s && containers(s).length > 0);

	test("the live rounds of the box are the box's, this server's are its own", async () => {
		// with Docker and machines on, so that this server has containers of its own
		const h = await setup({
			features: ["home", "activity", "settings", "docker", "machines"],
		});
		await heard(h);
		const ws = await socket(h);
		ws.subscribe(1, "activity.live", { box: BOX });
		ws.subscribe(2, "activity.live");
		// a watched computer is read every 5 seconds; containers have numbers from the second reading on
		await vi.waitFor(
			() => {
				expect(rounds(ws.of(1)).length).toBeGreaterThan(0);
				expect(rounds(ws.of(2)).length).toBeGreaterThan(0);
			},
			{ timeout: 20_000, interval: 100 },
		);
		const theirs = containers(await data(h, "activity.snapshot", { box: BOX }));
		const ours = containers(await data(h, "activity.snapshot"));
		expect(theirs.filter((key) => ours.includes(key))).toEqual([]);
		for (const round of rounds(ws.of(1)))
			expect(containers(round)).toEqual(theirs);
		for (const round of rounds(ws.of(2)))
			expect(containers(round)).toEqual(ours);
	}, 30_000);

	// Home shows numbers only of a computer that is live, whatever its service still holds.
	test("glance gives no numbers of a computer that is not live", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		cleanup.push(() => {
			db.$client.close();
		});
		// both services hold a round: only the state says whether it may be shown
		const holding = {
			snapshot: () => ({
				at: 5,
				rows: [{ kind: "host", key: "host", cpuPct: 7, memBytes: 3 }],
			}),
			hardwareSnapshot: () => null,
		};
		const caller = appRouter.createCaller({
			session: { id: "s1", ownerId: "owner-1" },
			ip: "10.0.0.5",
			network: "lan",
			peer: "127.0.0.1",
			services: {
				activity: holding,
				boxActivity: {
					for: () => holding,
					state: () => ({ state: "away", since: 1, lastAt: 1 }),
				},
				boxes: { list: () => [{ id: BOX, name: "box-2", color: "teal" }] },
			},
			deps: {
				db,
				clock: () => 10,
				config: { features: ["activity"] },
				host: {},
				auth: { isActive: () => true },
			},
		} as unknown as Context);
		const [own, box] = await caller.activity.glance();
		expect(own?.values).not.toBeNull();
		expect(box).toMatchObject({ box: BOX, state: "away", values: null });
	});

	// Why a box's update failed is what its installer said: the box's own text, which was read under Settings only.
	test.each([
		["the panel at home", "lan", {}, "the installer said this"],
		["the panel where Settings is hidden", "internet", {}, null],
		["the Assistant", "lan", { assistant: { chatId: "chat-1" } }, null],
	])("why an update failed, asked by %s", async (_who, network, over, text) => {
		const db = openDb(":memory:");
		runMigrations(db);
		cleanup.push(() => {
			db.$client.close();
		});
		const policy = structuredClone(PRESET);
		policy.levels.activity.internet = "view";
		writePolicy(db, policy, "owner-1", 1);
		const caller = appRouter.createCaller({
			session: { id: "s1", ownerId: "owner-1" },
			ip: "10.0.0.5",
			network,
			peer: "127.0.0.1",
			services: {
				activity: { snapshot: () => null, hardwareSnapshot: () => null },
				boxActivity: {
					state: () => ({
						state: "old",
						since: 1,
						lastAt: 1,
						update: { step: "failed", message: "the installer said this" },
					}),
				},
				boxes: { list: () => [{ id: BOX, name: "box-2", color: "teal" }] },
			},
			deps: {
				db,
				clock: () => 10,
				config: { features: ["activity"] },
				host: {},
				auth: { isActive: () => true },
			},
			...over,
		} as unknown as Context);
		for (const list of [
			await caller.activity.boxes(),
			await caller.activity.glance(),
		])
			expect(list[1]?.update).toEqual({ step: "failed", message: text });
	});

	// A session looks at three process lists at most: of whichever computers, together.
	test("one limit of open process lists holds for both computers together", async () => {
		const h = await setup();
		await heard(h);
		const ws = await socket(h);
		const list = { view: "processes" };
		ws.subscribe(1, "processes.overview", list);
		ws.subscribe(2, "processes.overview", list);
		ws.subscribe(3, "processes.overview", { ...list, box: BOX });
		await vi.waitFor(
			() => {
				for (const id of [1, 2, 3]) expect(ws.of(id).length).toBeGreaterThan(0);
			},
			{ timeout: 10_000 },
		);
		ws.subscribe(4, "processes.overview", { ...list, box: BOX });
		await vi.waitFor(() =>
			expect(ws.ended(4)).toBe(
				"UNAVAILABLE: Too many process lists are open. Close one and try again.",
			),
		);
	}, 20_000);

	/** Removes the box as the panel does: it asks for the password again. */
	async function removeBox(h: Harness) {
		const session = h.auth.validate(h.cookie, "lan");
		if (!session) throw new Error("no session");
		await h.auth.confirm(session, PASSWORD, undefined, "10.0.0.5");
		const res = await h.app.inject({
			method: "POST",
			url: "/trpc/boxes.remove",
			headers: {
				origin: ORIGIN,
				"content-type": "application/json",
				cookie: h.cookie,
				"x-neo-csrf": h.csrf,
			},
			payload: JSON.stringify({ id: BOX, forget: true }),
		});
		expect(res.statusCode, res.body).toBe(200);
	}

	// Without Activity no service of the boxes is there to remove what was saved while it was on.
	test("a removed box's rows go also while Activity is switched off", async () => {
		const h = await setup({ features: ["home", "settings"] });
		h.db.$client.exec(
			`insert into activity_box_sample (box, ts, tier, kind, key) values ('${BOX}', ${Date.now()}, 'm1', 'host', 'host')`,
		);
		const rows = () =>
			h.db.$client
				.prepare("select count(*) from activity_box_sample")
				.pluck()
				.get();
		expect(rows()).toBe(1);
		await removeBox(h);
		await vi.waitFor(() => expect(rows()).toBe(0));
	}, 20_000);

	test("removing a box ends what was following it", async () => {
		const h = await setup();
		await heard(h);
		const ws = await socket(h);
		ws.subscribe(1, "activity.live", { box: BOX });
		ws.subscribe(2, "activity.hardware.live", { box: BOX });
		ws.subscribe(3, "processes.overview", { view: "processes", box: BOX });
		await vi.waitFor(
			() => {
				for (const id of [1, 2, 3]) expect(ws.of(id).length).toBeGreaterThan(0);
			},
			{ timeout: 10_000 },
		);
		await removeBox(h);
		await vi.waitFor(() => {
			for (const id of [1, 2, 3])
				expect(ws.ended(id)).toBe("NOT_FOUND: There is no such box");
		});
		// the page that was open has no numbers left to show as current
		expect(ws.of(1).at(-1)).toEqual({ kind: "snapshot", latest: null });
	}, 20_000);

	test("the hardware of the box is followed like this server's", async () => {
		const h = await setup();
		await heard(h);
		const ws = await socket(h);
		ws.subscribe(1, "activity.hardware.live", { box: BOX });
		await vi.waitFor(() => expect(ws.of(1).length).toBeGreaterThan(0), {
			timeout: 10_000,
		});
		expect(Array.isArray(ws.of(1)[0]?.threads)).toBe(true);
	}, 15_000);
});
