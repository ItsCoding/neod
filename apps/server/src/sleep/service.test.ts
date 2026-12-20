import { createSocket } from "node:dgram";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActivityEventInput, SleepSettings } from "@neo/shared";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { publicHostname, stackExposure } from "../db/schema.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import { probe, StackSleep, type StackSleepDeps } from "./service.js";
import { AccessLog } from "./signals.js";

const SETTINGS = SleepSettings.parse({
	idleMinutes: 10,
	mode: "stop",
	readyPath: "/",
	readyTimeout: 5,
	ignorePaths: [],
	policies: {},
});

let h: StackHarness;
let app: Server;
let port: number;
let dir: string;
let sleep: StackSleep;
let applied: { ok: boolean; message?: string }[];
let events: ActivityEventInput[];
let attached: Set<string>;
let routed: boolean;
let gatewayApply: ReturnType<typeof vi.fn>;
let failures: unknown[];
let routeReads: number;

let logPort = 0;
/** The jobs run apart and end in a poll, as they do on the real host. */
let jobsApart = false;

function deps(): StackSleepDeps {
	gatewayApply = vi.fn(async () => applied.shift() ?? { ok: true });
	const gateway = {
		apply: gatewayApply,
		names: () => ({ base: "example.org", sub: "lab" }),
		disabledRoutes: () => [],
		routesOf: (_kind: string, id: string) =>
			(routeReads++, routed)
				? [
						{
							id: "abcdefabcdef",
							owner: { kind: "stack", id, slot: "web" },
							label: "demo",
							upstream: { host: "127.0.0.1", port, scheme: "http" },
						},
					]
				: [],
		assertRouteUpstream: () => {},
	};
	return {
		db: h.db,
		stacks: h.service,
		jobs: h.jobs,
		gateway: gateway as unknown as StackSleepDeps["gateway"],
		docker: h.host.docker,
		activity: h.host.activity,
		caddy: h.host.caddy,
		ipam: {
			forStack: () => [{ service: "web", ip: "127.0.0.1" }],
		} as unknown as StackSleepDeps["ipam"],
		now: () => h.now.value,
		error: (e: unknown) => void failures.push(e),
		attached: () => attached,
		events: () => ({ push: (e: ActivityEventInput) => !!events.push(e) }),
		paths: {
			waker: join(dir, "wake.sock"),
			logPort,
			markers: join(dir, "markers"),
			heartbeat: join(dir, "beat.sock"),
			remove: join(dir, "remove.sock"),
		},
		tickMs: 3_600_000,
	};
}

beforeEach(async () => {
	h = stackHarness(jobsApart ? { runner: { delayMs: 150 } } : {});
	if (jobsApart) await h.jobs.startup();
	dir = mkdtempSync(join(tmpdir(), "neo-s-"));
	applied = [];
	events = [];
	attached = new Set();
	routed = true;
	failures = [];
	routeReads = 0;
	logPort = 0;
	app = createServer((req, res) => {
		res.writeHead(
			req.url === "/redirect" ? 302 : req.url === "/health" ? 503 : 404,
			{ location: "/next" },
		);
		res.end();
	});
	app.listen(0, "127.0.0.1");
	await once(app, "listening");
	port = (app.address() as AddressInfo).port;
	sleep = new StackSleep(deps());
	await sleep.start();
});

afterEach(async () => {
	await sleep.close();
	app.close();
	await h.close();
	rmSync(dir, { recursive: true, force: true });
});

async function stack(name = "demo"): Promise<string> {
	const made = await h.service.create(inlineInput(name, { deploy: true }));
	await h.jobs.ended(made.jobId as string);
	return (h.service.store.byName(name) as { id: string }).id;
}

const running = async (name = "demo") =>
	(await h.host.docker.containers({ project: name, all: true })).filter(
		(c) => c.project === name && c.state === "running",
	).length;

const markers = () => {
	try {
		return readdirSync(join(dir, "markers")).sort();
	} catch {
		return [];
	}
};

const state = async (name = "demo") =>
	(await sleep.view(name)).status?.state ?? null;

const stackId = async (name = "demo") =>
	(h.service.store.byName(name) as { id: string }).id;

async function asleep(name = "demo"): Promise<void> {
	await sleep.command(name, "sleep");
	await waitFor(async () => (await state(name)) === "asleep", "asleep");
}

describe("probe", () => {
	test("asks with the route's name, follows nothing, and a path of the owner's must succeed", async () => {
		const seen: string[] = [];
		app.on("request", (req) => seen.push(`${req.headers.host}${req.url}`));
		const target = {
			key: "k",
			slot: "s",
			host: "demo.lab.example.org",
			kind: "private" as const,
			tier: "internal" as const,
			upstream: {
				host: "127.0.0.1",
				port,
				scheme: "http" as const,
				tlsInsecure: false,
			},
		};
		expect(await probe(target, "/")).toBe(true);
		expect(await probe(target, "/redirect")).toBe(true);
		expect(await probe(target, "/health")).toBe(false);
		expect(await probe(target, "/missing")).toBe(false);
		expect(seen).toEqual(
			["/", "/redirect", "/health", "/missing"].map((p) => target.host + p),
		);
		expect(
			await probe(
				{ ...target, upstream: { ...target.upstream, port: 1 } },
				"/",
			),
		).toBe(false);
	});
});

describe("StackSleep", () => {
	test("says why it cannot be switched on", async () => {
		await h.service.create(inlineInput("demo"));
		expect((await sleep.view("demo")).reason).toBe("Deploy the stack first.");
		routed = false;
		await stack("other");
		expect((await sleep.view("other")).reason).toBe(
			"Publish a private or Cloudflare URL first.",
		);
		await expect(sleep.save("other", SETTINGS)).rejects.toThrow("Publish");
	});

	test("a name added after the last deploy says to deploy again", async () => {
		routed = false;
		const id = await stack();
		h.db
			.insert(stackExposure)
			.values({
				id: "abc123abc123",
				stackId: id,
				label: "demo",
				service: "web",
				port: 80,
				enabled: true,
				access: { kind: "any" },
				auth: "none",
				updatedAt: 1,
			})
			.run();
		expect((await sleep.view("demo")).reason).toBe(
			"Deploy the stack again so that its URL reaches it.",
		);
	});

	test("switching on serves the private and the public name through the gate, with their tiers", async () => {
		const id = await stack();
		h.db
			.insert(publicHostname)
			.values({
				id: "pub1",
				stackId: id,
				kind: "stack",
				hostname: "demo.example.org",
				zone: "example.org",
				service: "web",
				port,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		await sleep.save("demo", SETTINGS);
		const input = sleep.gatewayInput();
		expect([...(input?.routes ?? [])].map(([key, r]) => [key, r.tier])).toEqual(
			[
				["private:abcdefabcdef", "internal"],
				["public:demo.example.org", "public"],
			],
		);
		expect(input?.markerDir).toBe(join(dir, "markers"));
		const view = await sleep.view("demo");
		expect(view.enabled).toBe(true);
		expect(view.urls.map((u) => [u.host, u.open])).toEqual([
			["demo.lab.example.org", false],
			["demo.example.org", true],
		]);
		expect(view.status?.state).toBe("awake");
	});

	test("a configuration the gateway refuses is not kept", async () => {
		await stack();
		applied = [{ ok: false, message: "no" }];
		await expect(sleep.save("demo", SETTINGS)).rejects.toThrow(
			"did not take the sleep settings",
		);
		expect((await sleep.view("demo")).enabled).toBe(false);
		expect(sleep.gatewayInput()?.routes.size).toBe(0);
	});

	test("at least one URL must be allowed to wake it", async () => {
		await stack();
		await expect(
			sleep.save("demo", {
				...SETTINGS,
				policies: { "private:web": "never" },
			}),
		).rejects.toThrow("at least one URL");
	});

	test("Sleep now stops the containers and Wake now starts them again, with history and Activity lines", async () => {
		const id = await stack();
		await sleep.save("demo", SETTINGS);
		await asleep();
		expect(await running()).toBe(0);
		expect(sleep.dormant(id)).toBe(true);
		// the gate of the route is switched by its marker
		expect(markers()).toEqual(["private-web"]);
		expect((await h.service.list())[0]?.sleep?.state).toBe("asleep");
		h.now.value += 60_000;
		const applies = gatewayApply.mock.calls.length;
		await sleep.command("demo", "wake");
		await waitFor(async () => (await state()) === "awake", "awake");
		expect(await running()).toBe(1);
		expect(markers()).toEqual([]);
		// neither the sleep nor the wake reloaded the gateway
		expect(gatewayApply.mock.calls.length).toBe(applies);
		const view = await sleep.view("demo");
		expect(view.history.tiers).toEqual({ owner: 1 });
		expect(view.history.days[0]?.wakes).toBe(1);
		expect(view.history.typicalMs).not.toBeNull();
		expect(events.map((e) => e.title)).toEqual([
			"demo went to sleep",
			expect.stringMatching(/^demo woke: Wake now, \d+ s$/),
		]);
	});

	test("a request to a sleeping URL is answered from memory: no route, DB or gateway reads per request", async () => {
		await stack();
		await sleep.save("demo", {
			...SETTINGS,
			policies: { "private:web": "browser" },
		});
		await asleep();
		const asked = () =>
			new Promise<number>((resolve, reject) => {
				const req = request(
					{
						socketPath: join(dir, "wake.sock"),
						path: "/wake/x",
						headers: {
							"x-neo-wake": "private:web",
							"x-neo-wake-method": "GET",
						},
					},
					(res) => {
						res.resume();
						res.on("end", () => resolve(res.statusCode ?? 0));
					},
				);
				req.on("error", reject);
				req.end();
			});
		const reads = routeReads;
		for (let i = 0; i < 20; i++) expect(await asked()).toBe(503);
		expect(routeReads).toBe(reads);
	});

	test("the card can say what keeps an awake stack awake: a dead log, then the measuring of its traffic", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		expect((await sleep.view("demo")).status?.staysAwake).toBe("log");
		// a forged line does not count as Caddy's
		const socket = createSocket("udp4");
		const send = (host: string) =>
			new Promise<void>((resolve, reject) =>
				socket.send(
					`${JSON.stringify({ request: { host }, status: 200 })}\n`,
					sleep.gatewayInput()?.logPort ?? 0,
					"127.0.0.1",
					(error) => (error ? reject(error) : resolve()),
				),
			);
		await send("neo-heartbeat");
		await send("neo-heartbeat-forged");
		await new Promise((r) => setTimeout(r, 100));
		expect((await sleep.view("demo")).status?.staysAwake).toBe("log");
		// Caddy answers neo's ping and logs it
		const caddy = createServer((req, res) => {
			res.writeHead(204).end();
			void send(req.headers.host ?? "");
		});
		await new Promise<void>((resolve) =>
			caddy.listen(join(dir, "beat.sock"), resolve),
		);
		await sleep.tick();
		await waitFor(
			async () => (await sleep.view("demo")).status?.staysAwake !== "log",
			"the heartbeat",
		);
		caddy.close();
		socket.close();
		expect((await sleep.view("demo")).status?.staysAwake).toBe("measuring");
		await asleep();
		expect((await sleep.view("demo")).status?.staysAwake).toBeNull();
	});

	test("a program that holds the log port before neod starts does not stop the sleep service: neod binds another port and Caddy follows it", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		await asleep();
		await sleep.close();
		const holder = createSocket("udp4");
		await new Promise<void>((resolve) =>
			holder.bind(0, "127.0.0.1", () => resolve()),
		);
		try {
			logPort = holder.address().port;
			sleep = new StackSleep(deps());
			await sleep.start();
			const given = sleep.gatewayInput()?.logPort ?? 0;
			expect(given).toBeGreaterThan(0);
			expect(given).not.toBe(logPort);
			// the stack is still asleep behind its gate, and a wake works
			expect(sleep.dormant(await stackId())).toBe(true);
			expect(markers()).toEqual(["private-web"]);
			expect((await sleep.view("demo")).problem).toBeNull();
			expect(failures.map(String).join()).toContain("is taken");
			await sleep.command("demo", "wake");
			await waitFor(async () => (await state()) === "awake", "awake");
		} finally {
			holder.close();
		}
	});

	test("when no port can be bound at all, sleeping stacks still wake, nothing falls asleep, and the card and Attention say so", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		await asleep();
		await sleep.close();
		const listen = vi
			.spyOn(AccessLog.prototype, "listen")
			.mockRejectedValue(new Error("EADDRNOTAVAIL"));
		try {
			sleep = new StackSleep(deps());
			await sleep.start();
			// the gate is still there for the asleep stack
			expect(sleep.gatewayInput()).toBeDefined();
			expect(markers()).toEqual(["private-web"]);
			const view = await sleep.view("demo");
			expect(view.problem).toContain("cannot open a port");
			expect(view.status?.state).toBe("asleep");
			expect((await h.service.list())[0]?.sleep?.problem).toBe(true);
			await sleep.command("demo", "wake");
			await waitFor(async () => (await state()) === "awake", "awake");
			expect((await sleep.view("demo")).status?.staysAwake).toBe("log");
			// the next tick tries again, and the port is there
			listen.mockRestore();
			await sleep.tick();
			expect((await sleep.view("demo")).problem).toBeNull();
		} finally {
			listen.mockRestore();
		}
	});

	test("going to sleep does not ask the gateway for a new configuration", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		const applies = gatewayApply.mock.calls.length;
		await asleep();
		expect(gatewayApply.mock.calls.length).toBe(applies);
		expect(markers()).toEqual(["private-web"]);
	});

	test("a marker folder that cannot be written keeps the stack running", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		// a file where the folder should be
		rmSync(join(dir, "markers"), { recursive: true });
		writeFileSync(join(dir, "markers"), "");
		await expect(sleep.command("demo", "sleep")).resolves.toBeUndefined();
		await waitFor(async () => failures.length > 0, "the error");
		await waitFor(async () => (await state()) === "awake", "awake again");
		expect(await running()).toBe(1);
		expect((await sleep.view("demo")).status?.lastError).toContain("marker");
	});

	test("a stop that really fails keeps the stack awake, and the owner is told why in the stack's Activity line and on its card", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		const compose = vi
			.spyOn(h.host.docker.compose, "action")
			.mockRejectedValue(new Error("cannot stop web: device busy\u0007"));
		try {
			await sleep.command("demo", "sleep");
			await waitFor(() => events.length > 0, "told");
		} finally {
			compose.mockRestore();
		}
		await waitFor(async () => (await state()) === "awake", "awake again");
		expect(await running()).toBe(1);
		expect(markers()).toEqual([]);
		const failed = events.find((e) => e.title === "demo did not go to sleep");
		expect(failed?.detail).toBe(
			"The stack did not stop: The stack job (stop) failed: cannot stop web: device busy. Check the stack's logs and the gateway.",
		);
		expect((await sleep.view("demo")).status?.lastError).toContain(
			"device busy",
		);
	});

	test("pause keeps the containers and unpauses them on wake", async () => {
		await stack();
		await sleep.save("demo", { ...SETTINGS, mode: "pause" });
		await asleep();
		const paused = await h.host.docker.containers({
			project: "demo",
			all: true,
		});
		expect(paused.map((c) => c.state)).toEqual(["paused"]);
		await sleep.command("demo", "wake");
		await waitFor(async () => (await state()) === "awake", "awake");
		expect(await running()).toBe(1);
	});

	test("an attached terminal refuses Sleep now", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		const [c] = await h.host.docker.containers({ project: "demo", all: true });
		attached.add((c as { id: string }).id);
		await expect(sleep.command("demo", "sleep")).rejects.toThrow("in use");
		expect(await running()).toBe(1);
	});

	test("a stop by the owner is not woken by requests, and a start makes it awake again", async () => {
		const id = await stack();
		await sleep.save("demo", SETTINGS);
		await asleep();
		const { jobId } = await h.service.action({
			name: "demo",
			action: "stop",
			opId: opId(),
		});
		await h.jobs.ended(jobId);
		await waitFor(async () => (await state()) === "stopped", "stopped");
		expect(sleep.dormant(id)).toBe(false);
		await expect(sleep.command("demo", "wake")).rejects.toThrow("Start");
		const up = await h.service.action({
			name: "demo",
			action: "up",
			opId: opId(),
		});
		await h.jobs.ended(up.jobId);
		await waitFor(async () => (await state()) === "awake", "awake");
	});

	test("switching off wakes first", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		await asleep();
		await sleep.save("demo", null);
		expect(await running()).toBe(1);
		expect(sleep.gatewayInput()?.routes.size).toBe(0);
		expect((await sleep.view("demo")).enabled).toBe(false);
		// the settings are remembered
		expect((await sleep.view("demo")).settings?.idleMinutes).toBe(10);
	});

	test("the settings and the state survive a restart of neod", async () => {
		const id = await stack();
		await sleep.save("demo", SETTINGS);
		await asleep();
		await sleep.close();
		sleep = new StackSleep(deps());
		await sleep.start();
		expect(sleep.dormant(id)).toBe(true);
		expect(await state()).toBe("asleep");
		expect(markers()).toEqual(["private-web"]);
	});

	test("after a restart the markers follow the stored states: a lost one is written again, a stale one removed", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		await asleep();
		await sleep.close();
		rmSync(join(dir, "markers"), { recursive: true });
		mkdirSync(join(dir, "markers"));
		writeFileSync(join(dir, "markers", "private-gone"), "");
		sleep = new StackSleep(deps());
		await sleep.start();
		expect(markers()).toEqual(["private-web"]);
		// an awake stack: the tick takes a marker that should not be there away
		await sleep.command("demo", "wake");
		await waitFor(async () => (await state()) === "awake", "awake");
		writeFileSync(join(dir, "markers", "private-web"), "");
		await sleep.tick();
		expect(markers()).toEqual([]);
	});

	test("the uninstaller's socket wakes every stack and takes the switch off", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		await asleep();
		const text = await new Promise<string>((resolve, reject) => {
			const req = request(
				{
					socketPath: join(dir, "remove.sock"),
					method: "POST",
					path: "/prepare",
				},
				(res) => {
					let body = "";
					res.on("data", (chunk) => (body += chunk));
					res.on("end", () => resolve(`${res.statusCode} ${body}`));
				},
			);
			req.on("error", reject);
			req.end();
		});
		expect(text).toBe("200 demo: awake\n");
		expect(await running()).toBe(1);
		expect(existsSync(join(dir, "markers"))).toBe(false);
		expect((await sleep.view("demo")).enabled).toBe(false);
	});

	test("deleting the stack removes its sleep rows", async () => {
		await stack();
		await sleep.save("demo", SETTINGS);
		const removed = await h.service.delete({
			name: "demo",
			confirm: "demo",
			removeVolumes: false,
			removeProjectDir: false,
			opId: opId(),
		});
		await h.jobs.ended(removed.jobId);
		await waitFor(() => sleep.gatewayInput()?.routes.size === 0, "gone");
		expect(
			h.db.$client.prepare("select count(*) as n from sleep_target").get(),
		).toEqual({ n: 0 });
		expect(existsSync(join(dir, "wake.sock"))).toBe(true);
	});
});

describe("StackSleep with jobs that run apart (the real host's runner)", () => {
	beforeAll(() => {
		jobsApart = true;
	});
	afterAll(() => {
		jobsApart = false;
	});

	/** Creates and deploys the stack, and waits for the deploy job on its row (what the owner sees). */
	async function deployed(): Promise<void> {
		const made = await h.service.create(inlineInput("demo", { deploy: true }));
		await waitFor(
			() =>
				["succeeded", "failed"].includes(
					h.jobs.get(made.jobId as string)?.state ?? "",
				),
			"the deploy",
		);
		expect(h.jobs.get(made.jobId as string)?.state).toBe("succeeded");
	}

	test("Sleep now waits for the stop job that was started, however late it ends: asleep, marker kept, no failure", async () => {
		await deployed();
		await sleep.save("demo", SETTINGS);
		await sleep.command("demo", "sleep");
		await waitFor(async () => (await state()) === "asleep", "asleep", 2500);
		expect(await running()).toBe(0);
		expect(markers()).toEqual(["private-web"]);
		expect((await sleep.view("demo")).status?.lastError).toBeNull();
		expect(events.map((e) => e.title)).toEqual(["demo went to sleep"]);
		// a tick later it is still asleep, not "stopped by outside neo"
		await sleep.tick();
		expect(await state()).toBe("asleep");
	});

	test("Wake now waits for the start job, and the stack is awake with its gate open", async () => {
		await deployed();
		await sleep.save("demo", SETTINGS);
		await sleep.command("demo", "sleep");
		await waitFor(async () => (await state()) === "asleep", "asleep", 2500);
		await sleep.command("demo", "wake");
		await waitFor(async () => (await state()) === "awake", "awake", 2500);
		expect(await running()).toBe(1);
		expect(markers()).toEqual([]);
		expect(events.map((e) => e.title)).toEqual([
			"demo went to sleep",
			expect.stringMatching(/^demo woke: Wake now, \d+ s$/),
		]);
	});

	test("the owner's stop is told when its job ended, not before: the stack is stopped, not awake", async () => {
		await deployed();
		await sleep.save("demo", SETTINGS);
		const stopped = await h.service.action(
			{ name: "demo", action: "stop", opId: opId() },
			"owner",
		);
		await waitFor(
			() => h.jobs.get(stopped.jobId)?.state === "succeeded",
			"the stop job",
		);
		await waitFor(async () => (await state()) === "stopped", "stopped", 2500);
		expect(await running()).toBe(0);
	});
});
