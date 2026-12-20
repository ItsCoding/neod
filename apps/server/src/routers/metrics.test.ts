import type { AddressInfo } from "node:net";
import type { MetricsDriver } from "@neo/host";
import { createHost } from "@neo/host";
import type { HostSample } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { type Auth, createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	type MetricsEvent,
	MetricsService,
	type Timers,
} from "../metrics/service.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

function sampleAt(timestamp: number, cpuPercent: number): HostSample {
	return {
		timestamp,
		cpuPercent,
		load1: 0,
		load5: 0,
		load15: 0,
		memory: { total: 1, used: 0, cache: 0 },
		disk: { total: 1, used: 0, readBps: 0, writeBps: 0 },
		network: [],
	};
}

interface Pending {
	callback: () => void;
}

// The clock moves and timers fire only when a test says so; the sample's cpu counts up for each call.
function fakeHost() {
	let now = T0;
	let samples = 0;
	const pending: Pending[] = [];
	const timers: Timers = {
		setTimeout(callback) {
			const entry: Pending = { callback };
			pending.push(entry);
			return entry;
		},
		clearTimeout(handle) {
			const index = pending.indexOf(handle as Pending);
			if (index >= 0) pending.splice(index, 1);
		},
	};
	const driver: MetricsDriver = {
		async sample() {
			samples += 1;
			return sampleAt(now, samples);
		},
	};
	const metrics = new MetricsService({ driver, clock: () => now, timers });
	// Moves the clock on, runs the armed tick, and lets its sample land.
	async function tick(afterMs: number): Promise<void> {
		now += afterMs;
		const next = pending.shift();
		if (!next) throw new Error("no tick is armed");
		next.callback();
		await new Promise((resolve) => setImmediate(resolve));
	}
	return { metrics, tick };
}

async function listen(metrics: MetricsService) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	const app = await createApp({
		db,
		auth,
		metrics,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => T0,
		config: {
			origins: [ORIGIN],
			features: ["home"],
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const { port } = app.server.address() as AddressInfo;
	return { app, auth, url: `ws://127.0.0.1:${port}/trpc` };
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

interface Frame {
	id: number;
	result?: { type: string; data?: MetricsEvent };
	error?: { message?: string; data: { neoCode?: string } };
}

// A WebSocket that queues every frame, so a test awaits them in the order the server sent them.
async function openSocket(url: string, headers: Record<string, string>) {
	const ws = new WebSocket(url, { headers });
	const queued: Frame[] = [];
	const waiting: Array<(frame: Frame) => void> = [];
	ws.on("message", (raw) => {
		const frame = JSON.parse(raw.toString()) as Frame;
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
		next: (): Promise<Frame> => {
			const frame = queued.shift();
			return frame
				? Promise.resolve(frame)
				: new Promise((resolve) => waiting.push(resolve));
		},
	};
}

const subscribeLive = (id: number) =>
	JSON.stringify({
		id,
		method: "subscription",
		params: { path: "metrics.live" },
	});

describe("metrics.live", () => {
	test("the first message is a snapshot, and each later sample is a delta", async () => {
		const host = fakeHost();
		const { app, auth, url } = await listen(host.metrics);
		await host.tick(0);
		const socket = await openSocket(url, {
			origin: ORIGIN,
			cookie: await signIn(app, auth),
		});

		socket.ws.send(subscribeLive(1));
		expect(await socket.next()).toEqual({ id: 1, result: { type: "started" } });
		const snapshot = await socket.next();
		expect(snapshot.result?.data).toEqual({
			kind: "snapshot",
			latest: expect.objectContaining({ timestamp: T0, cpuPercent: 1 }),
		});

		await host.tick(5_000);
		const delta = await socket.next();
		expect(delta.result?.data).toEqual({
			kind: "delta",
			sample: expect.objectContaining({ timestamp: T0 + 5_000, cpuPercent: 2 }),
		});
	});

	test("stopping the subscription removes it from the service", async () => {
		const host = fakeHost();
		const { app, auth, url } = await listen(host.metrics);
		await host.tick(0);
		const socket = await openSocket(url, {
			origin: ORIGIN,
			cookie: await signIn(app, auth),
		});

		socket.ws.send(subscribeLive(1));
		await socket.next();
		await socket.next();
		expect(host.metrics.subscriberCount).toBe(1);

		socket.ws.send(JSON.stringify({ id: 1, method: "subscription.stop" }));
		expect(await socket.next()).toEqual({ id: 1, result: { type: "stopped" } });
		await vi.waitFor(() => expect(host.metrics.subscriberCount).toBe(0));
	});

	test("a reconnect starts with a snapshot of the latest sample", async () => {
		const host = fakeHost();
		const { app, auth, url } = await listen(host.metrics);
		await host.tick(0);
		const cookie = await signIn(app, auth);

		const first = await openSocket(url, { origin: ORIGIN, cookie });
		first.ws.send(subscribeLive(1));
		await first.next();
		expect((await first.next()).result?.data).toMatchObject({
			kind: "snapshot",
			latest: { cpuPercent: 1 },
		});
		await host.tick(5_000);
		expect((await first.next()).result?.data).toMatchObject({ kind: "delta" });
		first.ws.close();
		await vi.waitFor(() => expect(host.metrics.subscriberCount).toBe(0));

		const second = await openSocket(url, { origin: ORIGIN, cookie });
		second.ws.send(subscribeLive(1));
		await second.next();
		expect((await second.next()).result?.data).toEqual({
			kind: "snapshot",
			latest: expect.objectContaining({ timestamp: T0 + 5_000, cpuPercent: 2 }),
		});
	});

	test("revoking the session mid-subscription ends the stream with UNAUTHENTICATED", async () => {
		const host = fakeHost();
		const { app, auth, url } = await listen(host.metrics);
		await host.tick(0);
		const cookie = await signIn(app, auth);
		const socket = await openSocket(url, { origin: ORIGIN, cookie });

		socket.ws.send(subscribeLive(1));
		await socket.next();
		await socket.next();
		expect(host.metrics.subscriberCount).toBe(1);

		auth.revoke((auth.validate(cookie, "lan") as { id: string }).id);
		await host.tick(5_000);
		const frame = await socket.next();
		expect(frame.error?.data.neoCode).toBe("UNAUTHENTICATED");
		expect(frame.error?.message).toBe("Sign in first");
		expect(frame.result?.data).toBeUndefined();
		await vi.waitFor(() => expect(host.metrics.subscriberCount).toBe(0));
	});

	test("a new subscription on an old socket is refused after the session is revoked", async () => {
		const host = fakeHost();
		const { app, auth, url } = await listen(host.metrics);
		await host.tick(0);
		const cookie = await signIn(app, auth);
		const socket = await openSocket(url, { origin: ORIGIN, cookie });
		auth.revoke((auth.validate(cookie, "lan") as { id: string }).id);

		socket.ws.send(subscribeLive(1));
		const reply = await socket.next();
		expect(reply.error?.data.neoCode).toBe("UNAUTHENTICATED");
		expect(host.metrics.subscriberCount).toBe(0);
	});

	test("an unauthenticated subscription is rejected and never subscribes", async () => {
		const host = fakeHost();
		const { url } = await listen(host.metrics);
		const socket = await openSocket(url, { origin: ORIGIN });

		socket.ws.send(subscribeLive(1));
		const reply = await socket.next();
		expect(reply.error?.data.neoCode).toBe("UNAUTHENTICATED");
		expect(host.metrics.subscriberCount).toBe(0);
	});
});

describe("metrics.history", () => {
	const historyUrl = (range: string) =>
		`/trpc/metrics.history?input=${encodeURIComponent(JSON.stringify({ range }))}`;

	test("each range returns points oldest first", async () => {
		const host = fakeHost();
		const { app, auth } = await listen(host.metrics);
		await host.tick(0);
		for (let i = 0; i < 10; i++) await host.tick(30_000);
		const cookie = await signIn(app, auth);

		for (const range of ["1h", "6h", "24h", "7d"]) {
			const res = await app.inject({
				url: historyUrl(range),
				headers: { cookie },
			});
			expect(res.statusCode).toBe(200);
			const times = (res.json().result.data as HostSample[]).map(
				(point) => point.timestamp,
			);
			expect(times.length).toBeGreaterThan(0);
			expect(times).toEqual([...times].sort((a, b) => a - b));
			expect(times.at(-1)).toBe(T0 + 300_000);
		}

		const hour = await app.inject({
			url: historyUrl("1h"),
			headers: { cookie },
		});
		expect(hour.json().result.data).toHaveLength(11);
	});

	test("an unknown range is a bad request, and no session is unauthorized", async () => {
		const host = fakeHost();
		const { app, auth } = await listen(host.metrics);
		const cookie = await signIn(app, auth);

		const bad = await app.inject({
			url: historyUrl("2h"),
			headers: { cookie },
		});
		expect(bad.statusCode).toBe(400);

		const anonymous = await app.inject({ url: historyUrl("1h") });
		expect(anonymous.statusCode).toBe(401);
	});
});
