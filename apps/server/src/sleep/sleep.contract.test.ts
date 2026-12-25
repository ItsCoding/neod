// Sleep when idle on the mock host, end to end: the real stack service, stack jobs, gateway service and waker. The test
// is Caddy: it reads the configuration the gateway loaded, asks the waker what that configuration says to ask, and writes
// the access log lines Caddy would write.

import { createSocket } from "node:dgram";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ActivityDriver,
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
	type MockCaddy,
} from "@neo/host";
import { SleepSettings } from "@neo/shared";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type MockInstance,
	test,
	vi,
} from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { Gateway } from "../gateway/service.js";
import { ProxyIpam } from "../stacks/ipam.js";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import { StackSleep } from "./service.js";
import { AccessLog } from "./signals.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const HOST = "demo.lab.example.test";

let h: StackHarness;
let fake: FakeCloudflare;
let caddy: MockCaddy;
let gateway: Gateway;
let sleep: StackSleep;
let heartbeat: Server;
let dir: string;
/** Each line neod has read from the access log, Caddy's pings included (nothing outside `AccessLog` shows those). */
let read: MockInstance<(text: string) => void>;

const path = (name: string) => join(dir, name);

/** The mock host's containers always move some bytes and CPU; these do nothing at all. */
const quietStats = async () => [];
const quiet = (activity: ActivityDriver): ActivityDriver => ({
	...activity,
	async scopes() {
		const snapshot = await activity.scopes();
		return {
			...snapshot,
			scopes: snapshot.scopes.map((s) => ({ ...s, cpuUsec: 0 })),
		};
	},
});

beforeEach(async () => {
	read = vi.spyOn(
		AccessLog.prototype as unknown as { line(text: string): void },
		"line",
	);
	h = stackHarness();
	dir = mkdtempSync(join(tmpdir(), "neo-s-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	caddy = createMockCaddy();
	gateway = new Gateway({
		db: h.db,
		clock: () => h.now.value,
		caddy,
		units: createMockUnits(["neo-caddy.service"]),
		addresses: createMockAddresses({ tailscale: createMockTailscale() }),
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 5,
		sleep: () => sleep?.gatewayInput(),
	});
	sleep = new StackSleep({
		db: h.db,
		stacks: h.service,
		jobs: h.jobs,
		gateway,
		docker: { containers: h.host.docker.containers, stats: quietStats },
		activity: quiet(h.host.activity),
		caddy,
		ipam: new ProxyIpam(h.db, "172.30.0.0/16"),
		now: () => h.now.value,
		error: (error) => {
			throw error;
		},
		attached: () => new Set(),
		events: () => undefined,
		paths: {
			waker: path("wake.sock"),
			logPort: 0,
			markers: path("markers"),
			heartbeat: path("beat.sock"),
			remove: path("remove.sock"),
		},
		probe: async () => true,
		tickMs: 3_600_000,
	});
	await sleep.start();
	await gateway.configure({
		names: { base: "example.test", sub: "lab" },
		token: TOKEN,
	});
	const made = await h.service.create(inlineInput("demo", { deploy: true }));
	await h.jobs.ended(made.jobId as string);
	const id = h.service.store.byName("demo")?.id as string;
	await gateway.putRoute({
		owner: { kind: "stack", id },
		label: "demo",
		upstream: {
			host: "192.168.1.60",
			port: 8096,
			scheme: "http",
			tlsInsecure: false,
		},
	});
});

afterEach(async () => {
	heartbeat?.close();
	await sleep.close();
	gateway.stop();
	await fake.close();
	await h.close();
	rmSync(dir, { recursive: true, force: true });
	read.mockRestore();
});

interface Gate {
	rewrite: { uri: string };
	headers: { request: { set: Record<string, string[]> } };
}

/** The gates in the configuration Caddy holds now. */
async function gates(): Promise<Gate[]> {
	const found: Gate[] = [];
	const walk = (node: unknown): void => {
		if (!node || typeof node !== "object") return;
		const o = node as { handler?: string; upstreams?: { dial: string }[] };
		if (
			o.handler === "reverse_proxy" &&
			o.upstreams?.[0]?.dial === `unix/${path("wake.sock")}`
		)
			found.push(node as Gate);
		else for (const value of Object.values(node)) walk(value);
	};
	walk(await caddy.config());
	return found;
}

/** The markers neo has written: the gates Caddy lets through to the waker. */
const marked = () => {
	try {
		return readdirSync(path("markers")).sort();
	} catch {
		return [];
	}
};

/** What Caddy does with a visitor's request for `url` while the gate stands. */
function ask(gate: Gate, url: string, headers: Record<string, string> = {}) {
	const set = gate.headers.request.set;
	return new Promise<{ status: number; proceed: boolean }>(
		(resolve, reject) => {
			const req = request(
				{
					socketPath: path("wake.sock"),
					path: gate.rewrite.uri.replace("{http.request.uri.path}?", url),
					headers: {
						host: HOST,
						"x-neo-wake": set["X-Neo-Wake"]?.[0] ?? "",
						"x-neo-wake-tier": set["X-Neo-Wake-Tier"]?.[0] ?? "",
						"x-neo-wake-method": "GET",
						"x-neo-wake-client": "192.168.1.30",
						...headers,
					},
				},
				(res) => {
					res.resume();
					res.on("end", () =>
						resolve({
							status: res.statusCode ?? 0,
							proceed: res.headers["x-neo-proceed"] === "1",
						}),
					);
				},
			);
			req.on("error", reject);
			req.end();
		},
	);
}

/** A line of Caddy's access log. */
function logLine(host: string, status = 200): Promise<void> {
	return new Promise((resolve, reject) => {
		const port = sleep.gatewayInput()?.logPort ?? 0;
		const socket = createSocket("udp4");
		socket.send(
			`${JSON.stringify({ ts: 1, request: { host }, status })}\n`,
			port,
			"127.0.0.1",
			(error) => {
				socket.close();
				if (error) reject(error);
				else resolve();
			},
		);
	});
}

/**
 * Lets `n` minutes pass, one tick each. The clock moves on only when neod has read what this minute put into the log
 * (the ping the tick sent and the visitor's line). A minute is more than half of what makes the log count as dead, so a
 * ping still on its way when the clock moves reads as a missed one, and the idle time starts again.
 */
async function minutes(n: number, visit?: () => Promise<void>) {
	for (let i = 0; i < n; i++) {
		h.now.value += 60_000;
		const expected =
			read.mock.calls.length + (heartbeat?.listening ? 1 : 0) + (visit ? 1 : 0);
		await visit?.();
		await sleep.tick();
		await waitFor(
			() => read.mock.calls.length >= expected,
			"the access log was read",
		);
	}
}

/** Caddy's heartbeat server: a ping becomes a log line. */
async function caddyHeartbeat(): Promise<void> {
	heartbeat = createServer((req, res) => {
		void logLine(req.headers.host ?? "").then(() => res.writeHead(204).end());
	});
	await new Promise<void>((resolve) =>
		heartbeat.listen(path("beat.sock"), resolve),
	);
}

const state = async () => (await sleep.view("demo")).status?.state;
const containers = async () =>
	(await h.host.docker.containers({ project: "demo", all: true })).map(
		(c) => c.state,
	);
const settings = (mode: "stop" | "pause") =>
	SleepSettings.parse({
		idleMinutes: 10,
		mode,
		readyPath: "/",
		readyTimeout: 30,
		ignorePaths: [],
		policies: {},
	});

describe.each([
	["stop", "exited"],
	["pause", "paused"],
] as const)("sleep when idle, %s", (mode, asleep) => {
	test("awake routes never ask neod; a sleeping one does, and a request wakes it", async () => {
		await sleep.save("demo", settings(mode));
		// the gate stands in the configuration all the time; a marker file turns it on
		expect(await gates()).toHaveLength(1);
		expect(marked()).toEqual([]);
		await sleep.command("demo", "sleep");
		await waitFor(async () => (await state()) === "asleep", "asleep");
		expect(await containers()).toEqual([asleep]);
		expect(marked()).toHaveLength(1);
		const [gate] = await gates();
		expect(await ask(gate as Gate, "/library")).toEqual({
			status: 200,
			proceed: true,
		});
		expect(await containers()).toEqual(["running"]);
		await waitFor(async () => marked().length === 0, "marker gone");
		expect(await gates()).toHaveLength(1);
		expect((await sleep.view("demo")).history.tiers).toEqual({ lan: 1 });
	});

	test("it falls asleep by itself only while the log is alive and quiet", async () => {
		await sleep.save("demo", settings(mode));
		// no heartbeat: a dead log counts as activity, for ever
		await minutes(30);
		expect(await state()).toBe("awake");
		await caddyHeartbeat();
		// requests keep it awake
		await minutes(30, () => logLine(HOST));
		expect(await state()).toBe("awake");
		// a refused visitor does not
		await minutes(20, () => logLine(HOST, 403));
		await waitFor(async () => (await state()) === "asleep", "asleep");
		expect(await containers()).toEqual([asleep]);
		expect(marked()).toHaveLength(1);
	});

	test("it does not fall asleep when the stack stopped being eligible after the switch was turned on", async () => {
		await sleep.save("demo", settings(mode));
		await caddyHeartbeat();
		// the stack's data changes behind the sleeper's back (here: it is no longer deployed)
		h.db.$client.prepare("update stack set deployed_rev = null").run();
		await minutes(30);
		await new Promise((r) => setTimeout(r, 100));
		expect(await state()).toBe("awake");
		// and not for want of a signal: the log is alive and the stack quiet
		expect((await sleep.view("demo")).status?.staysAwake).toBeNull();
		expect(await containers()).toEqual(["running"]);
		expect(marked()).toEqual([]);
	});
});
