import type { AddressInfo } from "node:net";
import {
	createHost,
	createMockActivity,
	createMockDocker,
	createMockHardware,
	createMockHelper,
	createMockVm,
	type HelperClient,
} from "@neo/host";
import { type FeatureId, NeoError } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { ActivityCollector } from "../activity/collector.js";
import { ActivityEvents } from "../activity/events.js";
import { HardwareCollector } from "../activity/hardware.js";
import { MetricStore } from "../activity/metric-store.js";
import { ActivityService } from "../activity/service.js";
import { ActivityStore } from "../activity/store.js";
import { createApp } from "../app.js";
import { type Auth, createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { hostZone } from "../backups/time.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { diskAppDay } from "../db/schema.js";
import { dayKey, shiftDay } from "../diskuse/days.js";
import type { Timers } from "../metrics/service.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	features: FeatureId[] = ["home", "activity"],
	options: {
		/** false: a service with no hardware round at all. */
		hardware?: boolean;
		helper?: Pick<HelperClient, "available" | "call">;
	} = {},
) {
	const state = { now: T0 };
	const pending: { callback: () => void }[] = [];
	const timers: Timers = {
		setTimeout(callback) {
			const entry = { callback };
			pending.push(entry);
			return entry;
		},
		clearTimeout(handle) {
			const index = pending.indexOf(handle as (typeof pending)[number]);
			if (index >= 0) pending.splice(index, 1);
		},
	};
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = () => state.now;
	const docker = createMockDocker();
	const vm = createMockVm();
	const activity = createMockActivity({ docker, vm, clock });
	const events = new ActivityEvents({ db, clock });
	const service = new ActivityService({
		collector: new ActivityCollector({ activity, docker, vm, clock }),
		store: new ActivityStore({ db, clock }),
		events,
		hardware:
			options.hardware === false
				? undefined
				: {
						collector: new HardwareCollector({
							hardware: createMockHardware({ clock }),
							helper: options.helper ?? createMockHelper({ now: clock }),
							clock,
						}),
						store: new MetricStore({ db, clock }),
					},
		host: () => null,
		facts: () => activity.facts(),
		clock,
		timers,
	});
	const auth = createAuth(db, { now: () => T0 });
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock,
		services: { activity: service },
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		service.stop();
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	async function tick(afterMs: number) {
		state.now += afterMs;
		pending.shift()?.callback();
		await new Promise((resolve) => setImmediate(resolve));
	}
	return { app, service, events, tick, state, auth, db };
}

async function signIn(app: FastifyInstance, auth: Auth): Promise<string> {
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
	return sessionCookieOf(res.headers["set-cookie"]) as string;
}

const query = (
	app: FastifyInstance,
	cookie: string | undefined,
	path: string,
	input?: unknown,
) =>
	app.inject({
		url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
		headers: cookie ? { cookie } : {},
	});

describe("queries", () => {
	test("snapshot, history, series, system and events answer with the mock host's numbers", async () => {
		const h = await setup();
		h.service.start();
		await h.tick(0);
		for (let i = 0; i < 14; i++) await h.tick(5_000);
		h.events.push({
			at: T0,
			kind: "deploy",
			title: "Deployed web",
			source: "stacks",
			subjectKind: "stack",
			subjectKey: "web",
		});
		const cookie = await signIn(h.app, h.auth);

		const snap = await query(h.app, cookie, "activity.snapshot");
		expect(snap.statusCode).toBe(200);
		const data = snap.json().result.data;
		expect(data.sources.cgroups.ok).toBe(true);
		expect(
			data.rows.some((r: { kind: string }) => r.kind === "container"),
		).toBe(true);
		expect(data.rows.some((r: { kind: string }) => r.kind === "unit")).toBe(
			true,
		);

		const unit = await query(h.app, cookie, "activity.history", {
			kind: "unit",
			key: "neo.service",
			range: "1h",
		});
		expect(unit.statusCode).toBe(200);
		expect(unit.json().result.data.length).toBeGreaterThan(0);

		const series = await query(h.app, cookie, "activity.series", {
			kind: "unit",
			range: "1h",
		});
		expect(series.json().result.data.length).toBeGreaterThan(1);

		const system = await query(h.app, cookie, "activity.system");
		expect(system.statusCode).toBe(200);
		expect(system.json().result.data.disks.length).toBeGreaterThan(0);

		const events = await query(h.app, cookie, "activity.events", {
			subjectKind: "stack",
			subjectKey: "web",
		});
		expect(events.json().result.data).toEqual([
			expect.objectContaining({ title: "Deployed web", subjectKey: "web" }),
		]);
	});

	test("bad inputs are refused before they reach the store", async () => {
		const h = await setup();
		const cookie = await signIn(h.app, h.auth);
		for (const [path, input] of [
			["activity.history", { kind: "net", key: "x", range: "1h" }],
			["activity.history", { kind: "unit", key: "x", range: "1y" }],
			["activity.history", { kind: "unit", key: "a\nb", range: "1h" }],
			["activity.history", { kind: "unit", key: "", range: "1h" }],
			["activity.series", { kind: "disk", range: "1h" }],
			["activity.series", { kind: "unit", range: "30d" }],
			["activity.events", { limit: 1000 }],
			["activity.events", { subjectKind: "nope" }],
		] as const) {
			const res = await query(h.app, cookie, path, input);
			expect(res.statusCode, `${path} ${JSON.stringify(input)}`).toBe(400);
		}
	});

	test("with the feature off, the router answers NOT_FOUND to a signed-in owner", async () => {
		const h = await setup(["home"]);
		const cookie = await signIn(h.app, h.auth);
		for (const path of ["activity.snapshot", "activity.system"]) {
			const res = await query(h.app, cookie, path);
			expect(res.statusCode).toBe(404);
			expect(res.json().error.data.neoCode).toBe("NOT_FOUND");
		}
	});

	test("nothing is answered without a session", async () => {
		const h = await setup();
		for (const path of [
			"activity.snapshot",
			"activity.system",
			"activity.events",
		]) {
			const res = await query(h.app, undefined, path);
			expect(res.statusCode, path).toBe(401);
		}
	});
});

describe("activity.live", () => {
	async function openSocket(app: FastifyInstance, cookie: string) {
		await app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = app.server.address() as AddressInfo;
		const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, {
			headers: { origin: ORIGIN, cookie },
		});
		const queued: Record<string, unknown>[] = [];
		const waiting: Array<(frame: Record<string, unknown>) => void> = [];
		ws.on("message", (raw) => {
			const frame = JSON.parse(raw.toString());
			const resolve = waiting.shift();
			if (resolve) resolve(frame);
			else queued.push(frame);
		});
		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => resolve());
			ws.once("error", reject);
		});
		cleanup.push(() => ws.terminate());
		return {
			ws,
			next: (): Promise<Record<string, unknown>> => {
				const frame = queued.shift();
				return frame
					? Promise.resolve(frame)
					: new Promise((r) => waiting.push(r));
			},
		};
	}
	const sub = JSON.stringify({
		id: 1,
		method: "subscription",
		params: { path: "activity.live" },
	});

	test("a snapshot first, then a delta per round, and unsubscribing frees the service", async () => {
		const h = await setup();
		h.service.start();
		await h.tick(0);
		await h.tick(5_000);
		const cookie = await signIn(h.app, h.auth);
		const socket = await openSocket(h.app, cookie);
		socket.ws.send(sub);
		expect(await socket.next()).toEqual({ id: 1, result: { type: "started" } });
		const first = (await socket.next()) as {
			result: { data: { kind: string; latest: { rows: unknown[] } } };
		};
		expect(first.result.data.kind).toBe("snapshot");
		expect(first.result.data.latest.rows.length).toBeGreaterThan(0);
		expect(h.service.subscriberCount).toBe(1);
		await h.tick(5_000);
		const second = (await socket.next()) as {
			result: { data: { kind: string } };
		};
		expect(second.result.data.kind).toBe("delta");
		socket.ws.send(JSON.stringify({ id: 1, method: "subscription.stop" }));
		await vi.waitFor(() => expect(h.service.subscriberCount).toBe(0));
	});

	test("a revoked session ends the stream with UNAUTHENTICATED", async () => {
		const h = await setup();
		h.service.start();
		await h.tick(0);
		const cookie = await signIn(h.app, h.auth);
		const socket = await openSocket(h.app, cookie);
		socket.ws.send(sub);
		await socket.next();
		await socket.next();
		h.auth.revoke((h.auth.validate(cookie, "lan") as { id: string }).id);
		await h.tick(5_000);
		const frame = (await socket.next()) as {
			error: { data: { neoCode: string } };
		};
		expect(frame.error.data.neoCode).toBe("UNAUTHENTICATED");
		await vi.waitFor(() => expect(h.service.subscriberCount).toBe(0));
	});

	test("an unauthenticated subscription never subscribes", async () => {
		const h = await setup();
		await h.app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = h.app.server.address() as AddressInfo;
		const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, {
			headers: { origin: ORIGIN },
		});
		cleanup.push(() => ws.terminate());
		const frame = await new Promise<{ error: { data: { neoCode: string } } }>(
			(resolve, reject) => {
				ws.on("open", () => ws.send(sub));
				ws.on("message", (raw) => resolve(JSON.parse(raw.toString())));
				ws.on("error", reject);
			},
		);
		expect(frame.error.data.neoCode).toBe("UNAUTHENTICATED");
		expect(h.service.subscriberCount).toBe(0);
	});
});

describe("activity.hardware", () => {
	/** Rounds of the service until a minute and a half has passed, so the 1 minute tier has points. */
	async function run(h: Awaited<ReturnType<typeof setup>>) {
		h.service.start();
		await h.tick(0);
		for (let i = 0; i < 20; i++) await h.tick(5_000);
	}

	test("through the app with the mock host: facts say 12 threads, series have points, power comes from the helper", async () => {
		const h = await setup();
		await run(h);
		const cookie = await signIn(h.app, h.auth);

		const facts = await query(h.app, cookie, "activity.hardware.facts");
		expect(facts.statusCode).toBe(200);
		expect(facts.json().result.data).toMatchObject({
			pstateMode: "active",
			threadCount: 12,
			coreCount: 6,
			sources: { cpu: { ok: true }, power: { ok: true, reason: null } },
		});

		const series = await query(h.app, cookie, "activity.hardware.series", {
			names: [
				"cpu.temp.tctl",
				"cpu.thread.0.usage",
				"power.package.w",
				"disk.sda.read.bps",
				"nfs.movies.latency.ms",
				"not.stored",
			],
			range: "1h",
		});
		expect(series.statusCode).toBe(200);
		const data = series.json().result.data as {
			name: string;
			points: { at: number; value: number }[];
		}[];
		expect(data.map((s) => s.name)).toEqual([
			"cpu.temp.tctl",
			"cpu.thread.0.usage",
			"power.package.w",
			"disk.sda.read.bps",
			"nfs.movies.latency.ms",
			"not.stored",
		]);
		for (const s of data.slice(0, 5))
			expect(s.points.length, s.name).toBeGreaterThan(0);
		expect(data[5]?.points).toEqual([]);
		// the mock's package is about 14 W
		const watts = data[2]?.points.at(-1)?.value ?? 0;
		expect(watts).toBeGreaterThan(8);
		expect(watts).toBeLessThan(20);
	});

	test("the snapshot of the Activity tabs carries a hardware source summary", async () => {
		const h = await setup();
		await run(h);
		const cookie = await signIn(h.app, h.auth);
		const snap = await query(h.app, cookie, "activity.snapshot");
		expect(snap.json().result.data.sources.hardware).toEqual({
			ok: true,
			reason: null,
		});
	});

	test("bad series inputs are refused before they reach the store", async () => {
		const h = await setup();
		const cookie = await signIn(h.app, h.auth);
		for (const input of [
			{ names: [], range: "1h" },
			{ names: Array.from({ length: 33 }, (_, i) => `a.${i}`), range: "1h" },
			{ names: ["CPU.temp"], range: "1h" },
			{ names: ["a b"], range: "1h" },
			{ names: ["a\nb"], range: "1h" },
			{ names: ["a'; drop table activity_metric; --"], range: "1h" },
			{ names: ["a".repeat(121)], range: "1h" },
			{ names: ["a"], range: "1y" },
			{ names: ["a"], range: "1h", tier: "m1" },
			{ range: "1h" },
		]) {
			const res = await query(h.app, cookie, "activity.hardware.series", input);
			expect(res.statusCode, JSON.stringify(input)).toBe(400);
		}
	});

	test("nothing is answered without a session", async () => {
		const h = await setup();
		for (const [path, input] of [
			["activity.hardware.facts", undefined],
			["activity.hardware.series", { names: ["a"], range: "1h" }],
		] as const) {
			const res = await query(h.app, undefined, path, input);
			expect(res.statusCode, path).toBe(401);
		}
	});

	test("with the feature off the whole hardware router is NOT_FOUND", async () => {
		const h = await setup(["home"]);
		const cookie = await signIn(h.app, h.auth);
		for (const [path, input] of [
			["activity.hardware.facts", undefined],
			["activity.hardware.series", { names: ["a"], range: "1h" }],
		] as const) {
			const res = await query(h.app, cookie, path, input);
			expect(res.statusCode, path).toBe(404);
			expect(res.json().error.data.neoCode).toBe("NOT_FOUND");
		}
	});

	test("a service with no hardware round answers NOT_FOUND", async () => {
		const h = await setup(["home", "activity"], { hardware: false });
		const cookie = await signIn(h.app, h.auth);
		const res = await query(h.app, cookie, "activity.hardware.facts");
		expect(res.statusCode).toBe(404);
	});

	test("what the helper says never reaches the client, only the fixed sentence", async () => {
		const helper = {
			available: async () => true,
			call: async () => {
				throw new NeoError(
					"UNAVAILABLE",
					"cannot open /sys/class/powercap/intel-rapl:0/energy_uj",
				);
			},
		} as unknown as HelperClient;
		const h = await setup(["home", "activity"], { helper });
		await run(h);
		const cookie = await signIn(h.app, h.auth);
		const facts = await query(h.app, cookie, "activity.hardware.facts");
		const text = JSON.stringify(facts.json());
		expect(facts.json().result.data.sources.power.ok).toBe(false);
		expect(text).not.toContain("/sys/class/powercap");
		expect(text).not.toContain("energy_uj");
		// the rest of the tab works
		const series = await query(h.app, cookie, "activity.hardware.series", {
			names: ["cpu.temp.tctl", "power.package.w"],
			range: "1h",
		});
		const data = series.json().result.data;
		expect(data[0].points.length).toBeGreaterThan(0);
		expect(data[1].points).toEqual([]);
	});

	describe("live", () => {
		async function openSocket(app: FastifyInstance, cookie: string) {
			await app.listen({ port: 0, host: "127.0.0.1" });
			const { port } = app.server.address() as AddressInfo;
			const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, {
				headers: { origin: ORIGIN, cookie },
			});
			const queued: Record<string, unknown>[] = [];
			const waiting: Array<(frame: Record<string, unknown>) => void> = [];
			ws.on("message", (raw) => {
				const frame = JSON.parse(raw.toString());
				const resolve = waiting.shift();
				if (resolve) resolve(frame);
				else queued.push(frame);
			});
			await new Promise<void>((resolve, reject) => {
				ws.once("open", () => resolve());
				ws.once("error", reject);
			});
			cleanup.push(() => ws.terminate());
			return {
				ws,
				next: (): Promise<Record<string, unknown>> => {
					const frame = queued.shift();
					return frame
						? Promise.resolve(frame)
						: new Promise((r) => waiting.push(r));
				},
			};
		}
		const sub = JSON.stringify({
			id: 1,
			method: "subscription",
			params: { path: "activity.hardware.live" },
		});

		test("the newest reading first, then one per round, and unsubscribing frees the service", async () => {
			const h = await setup();
			h.service.start();
			await h.tick(0);
			await h.tick(5_000);
			await h.tick(5_000);
			const cookie = await signIn(h.app, h.auth);
			const socket = await openSocket(h.app, cookie);
			socket.ws.send(sub);
			expect(await socket.next()).toEqual({
				id: 1,
				result: { type: "started" },
			});
			const first = (await socket.next()) as {
				result: { data: { at: number; threads: unknown[] } };
			};
			expect(first.result.data.threads).toHaveLength(12);
			await h.tick(5_000);
			const second = (await socket.next()) as {
				result: { data: { at: number } };
			};
			expect(second.result.data.at).toBeGreaterThan(first.result.data.at);
			socket.ws.send(JSON.stringify({ id: 1, method: "subscription.stop" }));
			await vi.waitFor(() => expect(h.service.hardwareSubscriberCount).toBe(0));
		});

		test("a revoked session ends the stream with UNAUTHENTICATED", async () => {
			const h = await setup();
			h.service.start();
			await h.tick(0);
			await h.tick(5_000);
			const cookie = await signIn(h.app, h.auth);
			const socket = await openSocket(h.app, cookie);
			socket.ws.send(sub);
			await socket.next();
			await socket.next();
			h.auth.revoke((h.auth.validate(cookie, "lan") as { id: string }).id);
			await h.tick(5_000);
			const frame = (await socket.next()) as {
				error: { data: { neoCode: string } };
			};
			expect(frame.error.data.neoCode).toBe("UNAUTHENTICATED");
			await vi.waitFor(() => expect(h.service.hardwareSubscriberCount).toBe(0));
		});

		test("an unauthenticated subscription never subscribes", async () => {
			const h = await setup();
			await h.app.listen({ port: 0, host: "127.0.0.1" });
			const { port } = h.app.server.address() as AddressInfo;
			const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, {
				headers: { origin: ORIGIN },
			});
			cleanup.push(() => ws.terminate());
			const frame = await new Promise<{ error: { data: { neoCode: string } } }>(
				(resolve, reject) => {
					ws.on("open", () => ws.send(sub));
					ws.on("message", (raw) => resolve(JSON.parse(raw.toString())));
					ws.on("error", reject);
				},
			);
			expect(frame.error.data.neoCode).toBe("UNAUTHENTICATED");
			expect(h.service.hardwareSubscriberCount).toBe(0);
		});

		test("with the feature off the subscription is refused", async () => {
			const h = await setup(["home"]);
			const cookie = await signIn(h.app, h.auth);
			const socket = await openSocket(h.app, cookie);
			socket.ws.send(sub);
			let frame = (await socket.next()) as {
				error?: { data: { neoCode: string } };
			};
			// a started frame may come before the refusal
			if (!frame.error) frame = (await socket.next()) as typeof frame;
			expect(frame.error?.data.neoCode).toBe("NOT_FOUND");
		});
	});
});

describe("disk use", () => {
	const input = { box: "local", range: "today" };

	test("answers with the counted rows of the box, per range", async () => {
		const h = await setup();
		for (const [daysAgo, written] of [
			[0, 2e9],
			[3, 5e9],
		] as const)
			h.db
				.insert(diskAppDay)
				.values({
					box: "local",
					day: shiftDay(dayKey(T0, hostZone()), -daysAgo),
					appKind: "machine",
					app: "build-vm",
					part: "",
					readBytes: 1e9,
					writeBytes: written,
				})
				.run();
		const cookie = await signIn(h.app, h.auth);
		const today = await query(h.app, cookie, "activity.diskUse", input);
		expect(today.statusCode).toBe(200);
		expect(today.json().result.data).toMatchObject({
			box: "local",
			range: "today",
			at: T0,
			firstDayOnly: false,
			away: null,
			writtenBytes: 2e9,
			rows: [{ id: "machine:build-vm", name: "build-vm", writtenBytes: 2e9 }],
		});
		const week = await query(h.app, cookie, "activity.diskUse", {
			box: "local",
			range: "7",
		});
		expect(week.json().result.data.writtenBytes).toBe(7e9);
	});

	test("needs a session, the feature, a box that is there and a range it knows", async () => {
		const h = await setup();
		const cookie = await signIn(h.app, h.auth);
		const status = async (as: string | undefined, value: unknown) =>
			(await query(h.app, as, "activity.diskUse", value)).statusCode;
		expect(await status(undefined, input)).toBe(401);
		expect(await status(cookie, { ...input, box: "box-0000dead" })).toBe(404);
		expect(await status(cookie, { ...input, range: "365" })).toBe(400);
		const off = await setup(["home"]);
		const other = await signIn(off.app, off.auth);
		expect(
			(await query(off.app, other, "activity.diskUse", input)).statusCode,
		).toBe(404);
	});
});
