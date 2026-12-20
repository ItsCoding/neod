import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:https";
import type { NetworkInterfaceInfo } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { OpenRequest, OpenResponse } from "./open.js";
import { LOCK_PAGE_HTML } from "./page.js";
import {
	createListeners,
	createLockApp,
	createRateLimiter,
	defaultRouteInterface,
	isSameOrigin,
	type LockDeps,
	readTlsFiles,
	resolveListenAddresses,
} from "./web.js";

const SECRET = "hunter2 correct horse 7731";
const HOST = "neo.example.net";

function setup(
	opts: {
		answers?: OpenResponse[];
		device?: boolean | (() => boolean);
		healthy?: boolean | (() => boolean);
		giveUpMs?: number;
		bindsUp?: boolean;
		/** What binds.sh wrote to /run/neo-unlock/binds-failed (raw text), or null. */
		failure?: string | null;
		/** What `binds.sh mount` wrote to /run/neo-unlock/checking while e2fsck runs (raw text), or null; may change over time. */
		checking?: string | null | (() => string | null);
	} = {},
) {
	const forwarded: OpenRequest[] = [];
	const logs: string[] = [];
	const exits: number[] = [];
	const scheduled: { fn: () => void; ms: number }[] = [];
	let t = 1_000_000;
	const answers = [...(opts.answers ?? [{ result: "opened" } as OpenResponse])];
	const deps: LockDeps = {
		forward: async (req) => {
			forwarded.push(req);
			return answers.shift() ?? { result: "opened" };
		},
		deviceOpen: async () =>
			typeof opts.device === "function"
				? opts.device()
				: (opts.device ?? false),
		panelHealthy: async () =>
			typeof opts.healthy === "function"
				? opts.healthy()
				: (opts.healthy ?? false),
		now: () => t,
		log: (l) => logs.push(l),
		onReady: () => exits.push(0),
		giveUpMs: opts.giveUpMs,
		bindsUp:
			opts.bindsUp === undefined
				? undefined
				: async () => opts.bindsUp as boolean,
		startFailure:
			opts.failure === undefined
				? undefined
				: async () => opts.failure as string | null,
		checkingNote:
			opts.checking === undefined
				? undefined
				: async () =>
						typeof opts.checking === "function"
							? opts.checking()
							: (opts.checking as string | null),
		schedule: (fn, ms) => scheduled.push({ fn, ms }),
	};
	const { app, state } = createLockApp(deps);
	return {
		app,
		state,
		forwarded,
		logs,
		exits,
		scheduled,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

const post = (
	app: ReturnType<typeof setup>["app"],
	body: unknown,
	headers: Record<string, string> = {},
	remoteAddress = "192.168.1.20",
) =>
	app.inject({
		method: "POST",
		url: "/unlock",
		remoteAddress,
		headers: {
			host: HOST,
			origin: `https://${HOST}`,
			"content-type": "application/json",
			...headers,
		},
		payload: typeof body === "string" ? body : JSON.stringify(body),
	});

describe("routes", () => {
	test("GET / is the page, with the security headers and no external asset", async () => {
		const { app } = setup();
		const res = await app.inject({
			method: "GET",
			url: "/",
			headers: { host: HOST },
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toContain("text/html");
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.headers["x-frame-options"]).toBe("DENY");
		expect(res.headers["referrer-policy"]).toBe("no-referrer");
		const csp = String(res.headers["content-security-policy"]);
		expect(csp).toContain("default-src 'self'");
		expect(csp).toContain("script-src 'self' 'unsafe-inline'");
		expect(csp).toContain("frame-ancestors 'none'");
		// nothing is loaded from elsewhere
		expect(res.body).not.toMatch(/(src|href)\s*=\s*["']?(https?:)?\/\//i);
		expect(res.body).not.toMatch(/url\(\s*["']?https?:/i);
		// the form never leaves the page: no action, and the secret is not in a URL
		expect(res.body).not.toMatch(/<form[^>]*action=/i);
	});

	test.each([
		["GET", "/healthz"],
		["GET", "/trpc/health.get"],
		["GET", "/assets/app.js"],
		["GET", "/unlock"],
		["POST", "/"],
		["DELETE", "/status"],
		["GET", "/status/x"],
	])("%s %s is a 404 or 405 and serves nothing", async (method, url) => {
		const { app } = setup();
		const res = await app.inject({
			method: method as "GET",
			url,
			headers: { host: HOST },
		});
		expect([404, 405]).toContain(res.statusCode);
		expect(res.body).not.toContain("<html");
	});

	test("HEAD is not served", async () => {
		const { app } = setup();
		const res = await app.inject({
			method: "HEAD",
			url: "/",
			headers: { host: HOST },
		});
		expect(res.statusCode).toBe(404);
	});
});

describe("POST /unlock", () => {
	test("a good password is forwarded with the client address and answers 200", async () => {
		const s = setup();
		const res = await post(s.app, { secret: SECRET });
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ result: "opened" });
		expect(s.forwarded).toEqual([
			{ op: "open", secret: SECRET, source: "192.168.1.20" },
		]);
	});

	test("the password is forwarded byte for byte: no Unicode normalisation, no trimming (the page and the CLI must agree; review I8)", async () => {
		const s = setup();
		const nfd = " é-é \u{1F511} ";
		await post(s.app, { secret: nfd });
		expect(s.forwarded[0]?.secret).toBe(nfd);
		expect(
			Buffer.from(s.forwarded[0]?.secret ?? "").equals(Buffer.from(nfd)),
		).toBe(true);
	});

	test("an IPv4-mapped IPv6 client address is stored as IPv4", async () => {
		const s = setup();
		await post(s.app, { secret: SECRET }, {}, "::ffff:10.0.0.9");
		expect(s.forwarded[0]?.source).toBe("10.0.0.9");
	});

	test("X-Forwarded-For is never believed", async () => {
		const s = setup();
		await post(s.app, { secret: SECRET }, { "x-forwarded-for": "6.6.6.6" });
		expect(s.forwarded[0]?.source).toBe("192.168.1.20");
	});

	test("a wrong password is 401 and nothing says why more than that", async () => {
		const s = setup({ answers: [{ result: "wrong" }] });
		const res = await post(s.app, { secret: SECRET });
		expect(res.statusCode).toBe(401);
		expect(res.json()).toEqual({ result: "wrong" });
	});

	test("busy is 409, already-open is 200, an error is 503 with the service's message", async () => {
		const s = setup({
			answers: [
				{ result: "busy" },
				{ result: "already-open" },
				{ result: "error", message: "state lock not configured" },
			],
		});
		expect((await post(s.app, { secret: SECRET })).statusCode).toBe(409);
		expect((await post(s.app, { secret: SECRET })).json()).toEqual({
			result: "already-open",
		});
		const err = await post(s.app, { secret: SECRET });
		expect(err.statusCode).toBe(503);
		expect(err.json().message).toBe("state lock not configured");
	});

	test("an unreachable open socket is a 503, not a crash", async () => {
		const s = setup();
		const app = createLockApp({
			forward: async () => {
				throw new Error(`ECONNREFUSED with ${SECRET} in it`);
			},
			deviceOpen: async () => false,
			panelHealthy: async () => false,
			log: (l) => s.logs.push(l),
			onReady: () => {},
		}).app;
		const res = await post(app, { secret: SECRET });
		expect(res.statusCode).toBe(503);
		expect(res.body).not.toContain(SECRET);
		expect(s.logs.join("\n")).not.toContain(SECRET);
	});

	test("a cross-origin POST is refused before anything is forwarded", async () => {
		const s = setup();
		for (const headers of [
			{ origin: "https://evil.example" },
			{ origin: "null" },
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "same-site" },
			{ origin: `http://${HOST}` },
		] as Record<string, string>[]) {
			const res = await post(s.app, { secret: SECRET }, headers);
			expect(res.statusCode, JSON.stringify(headers)).toBe(403);
		}
		// no Origin at all
		const noOrigin = await s.app.inject({
			method: "POST",
			url: "/unlock",
			headers: { host: HOST, "content-type": "application/json" },
			payload: JSON.stringify({ secret: SECRET }),
		});
		expect(noOrigin.statusCode).toBe(403);
		expect(s.forwarded).toHaveLength(0);
	});

	test("same-origin passes the check (Origin equals https://<Host>, Sec-Fetch-Site same-origin)", () => {
		expect(
			isSameOrigin({
				origin: "https://a.b",
				host: "a.b",
				"sec-fetch-site": "same-origin",
			}),
		).toBe(true);
		expect(isSameOrigin({ origin: "https://A.B:8443", host: "a.b:8443" })).toBe(
			true,
		);
		expect(isSameOrigin({ origin: "https://a.b", host: "a.b:8443" })).toBe(
			false,
		);
	});

	test("a body over 1 KiB is refused and nothing is forwarded", async () => {
		const s = setup();
		const res = await post(s.app, { secret: "x".repeat(2000) });
		expect(res.statusCode).toBe(413);
		expect(s.forwarded).toHaveLength(0);
		expect(res.body).not.toContain("xxxx");
	});

	test.each([
		["not JSON", "{nope"],
		["no secret", {}],
		["empty secret", { secret: "" }],
		["secret is a number", { secret: 5 }],
		["secret too long for the service", { secret: "x".repeat(513) }],
	])("a bad body (%s) is a 4xx and nothing is forwarded", async (_n, body) => {
		const s = setup();
		const res = await post(s.app, body);
		expect(res.statusCode).toBeGreaterThanOrEqual(400);
		expect(res.statusCode).toBeLessThan(500);
		expect(s.forwarded).toHaveLength(0);
	});

	test("a non-JSON content type is refused", async () => {
		const s = setup();
		const res = await post(s.app, `secret=${SECRET}`, {
			"content-type": "application/x-www-form-urlencoded",
		});
		expect(res.statusCode).toBeGreaterThanOrEqual(400);
		expect(s.forwarded).toHaveLength(0);
	});

	test("the secret never reaches the logger, in any outcome, nor a response body", async () => {
		const outcomes: OpenResponse[] = [
			{ result: "opened" },
			{ result: "wrong" },
			{ result: "busy" },
			{ result: "already-open" },
			{ result: "error", message: "cryptsetup failed (exit 4)" },
		];
		const s = setup({ answers: outcomes });
		const bodies: string[] = [];
		for (let i = 0; i < outcomes.length; i++) {
			bodies.push(
				(await post(s.app, { secret: SECRET }, {}, `10.0.0.${i + 1}`)).body,
			);
		}
		// refused ones too
		bodies.push(
			(await post(s.app, { secret: SECRET }, { origin: "https://evil" })).body,
		);
		bodies.push((await post(s.app, `{"secret":"${SECRET}`)).body);
		expect(s.logs.length).toBeGreaterThan(0);
		expect(s.logs.join("\n")).not.toContain(SECRET);
		expect(bodies.join("\n")).not.toContain(SECRET);
	});
});

describe("rate limit", () => {
	test("5 wrong passwords per address in 15 minutes, then 429 with the seconds to wait", async () => {
		const s = setup({
			answers: Array.from({ length: 10 }, () => ({ result: "wrong" as const })),
		});
		for (let i = 0; i < 5; i++) {
			expect((await post(s.app, { secret: SECRET })).statusCode).toBe(401);
		}
		const res = await post(s.app, { secret: SECRET });
		expect(res.statusCode).toBe(429);
		expect(res.json().retryAfter).toBeGreaterThan(0);
		expect(res.headers["retry-after"]).toBe(String(res.json().retryAfter));
		expect(s.forwarded).toHaveLength(5);
		// another address is not blocked
		expect(
			(await post(s.app, { secret: SECRET }, {}, "192.168.1.21")).statusCode,
		).toBe(401);
		// after 15 minutes the first address may try again
		s.advance(15 * 60 * 1000 + 1000);
		expect((await post(s.app, { secret: SECRET })).statusCode).toBe(401);
	});

	test("a refused request does not count: only wrong answers do", async () => {
		const s = setup({
			answers: Array.from({ length: 20 }, () => ({ result: "busy" as const })),
		});
		for (let i = 0; i < 8; i++) await post(s.app, { secret: SECRET });
		await post(s.app, { secret: SECRET }, { origin: "https://evil" });
		expect((await post(s.app, { secret: SECRET })).statusCode).toBe(409);
	});

	test("a good unlock is not counted", async () => {
		const s = setup();
		for (let i = 0; i < 8; i++)
			expect((await post(s.app, { secret: SECRET })).statusCode).toBe(200);
	});

	test("the limiter: global back-off doubles from 1 s after 10 failures and is capped at 60 s", () => {
		let t = 0;
		const l = createRateLimiter(() => t);
		// 10 failures from 10 addresses (none over its own limit)
		for (let i = 0; i < 10; i++) l.fail(`10.0.0.${i}`);
		const d1 = l.check("10.9.9.9");
		expect(d1).toEqual({ allowed: false, retryAfterS: 1 });
		t += 1000;
		expect(l.check("10.9.9.9")).toEqual({ allowed: true });
		l.fail("10.0.1.1"); // 11 failures: 2 s
		expect(l.check("10.9.9.9")).toEqual({ allowed: false, retryAfterS: 2 });
		t += 2000;
		expect(l.check("10.9.9.9")).toEqual({ allowed: true });
		for (let i = 0; i < 20; i++) l.fail(`10.1.0.${i}`); // 31 failures: 2^21 s capped
		expect(l.check("10.9.9.9")).toEqual({ allowed: false, retryAfterS: 60 });
		// everything ages out after 15 minutes
		t += 15 * 60 * 1000 + 1;
		expect(l.check("10.9.9.9")).toEqual({ allowed: true });
		expect(l.size()).toBe(0);
	});
});

describe("status", () => {
	test("locked, opening, starting, ready", async () => {
		let device = false;
		let healthy = false;
		const s = setup({ device: () => device, healthy: () => healthy });
		expect(
			(await s.app.inject({ method: "GET", url: "/status" })).json(),
		).toEqual({ state: "locked" });
		device = true;
		expect(
			(await s.app.inject({ method: "GET", url: "/status" })).json(),
		).toEqual({ state: "starting" });
		healthy = true;
		expect(
			(await s.app.inject({ method: "GET", url: "/status" })).json(),
		).toEqual({ state: "ready" });
	});

	test("opening while a request is in flight", async () => {
		let release: (r: OpenResponse) => void = () => {};
		const held = new Promise<OpenResponse>((r) => {
			release = r;
		});
		const app = createLockApp({
			forward: () => held,
			deviceOpen: async () => false,
			panelHealthy: async () => false,
			log: () => {},
			onReady: () => {},
		});
		const pending = post(app.app, { secret: SECRET });
		await new Promise((r) => setTimeout(r, 10));
		expect(await app.state()).toBe("opening");
		release({ result: "wrong" });
		await pending;
		expect(await app.state()).toBe("locked");
	});

	test("the page ends 3 s after ready, once", async () => {
		const s = setup({ device: true, healthy: true });
		await s.app.inject({ method: "GET", url: "/status" });
		await s.app.inject({ method: "GET", url: "/status" });
		expect(s.scheduled).toHaveLength(1);
		expect(s.scheduled[0]?.ms).toBe(3000);
		expect(s.exits).toEqual([]);
		s.scheduled[0]?.fn();
		expect(s.exits).toEqual([0]);
	});

	test("it does not end while starting, but gives up after the wait so that Caddy can take port 443", async () => {
		const s = setup({ device: true, healthy: false, giveUpMs: 120_000 });
		await s.app.inject({ method: "GET", url: "/status" });
		s.advance(60_000);
		await s.app.inject({ method: "GET", url: "/status" });
		expect(s.scheduled).toHaveLength(0);
		s.advance(61_000);
		const res = await s.app.inject({ method: "GET", url: "/status" });
		expect(res.json()).toEqual({ state: "starting" });
		expect(s.scheduled).toHaveLength(1);
	});

	test("the wait is over but the binds are not up: the page stays, says start-failed and logs it once (review M2)", async () => {
		const s = setup({
			device: true,
			healthy: false,
			giveUpMs: 120_000,
			bindsUp: false,
		});
		await s.app.inject({ method: "GET", url: "/status" });
		s.advance(121_000);
		for (let i = 0; i < 3; i++) {
			const res = await s.app.inject({ method: "GET", url: "/status" });
			expect(res.json()).toEqual({ state: "start-failed" });
		}
		expect(s.scheduled).toHaveLength(0);
		expect(
			s.logs.filter((l) => l.includes("not bound into place")),
		).toHaveLength(1);
		// and the page text tells the owner where to look
		expect(LOCK_PAGE_HTML).toContain("start-failed");
		expect(LOCK_PAGE_HTML).toContain("neo-state-binds.service");
	});

	test("a long file system check is not a failure: while the note 'checking' exists the page keeps saying starting, however long it takes (review m9)", async () => {
		const s = setup({
			device: true,
			healthy: false,
			giveUpMs: 120_000,
			bindsUp: false,
			checking: "checking 999",
		});
		for (let i = 0; i < 5; i++) {
			const res = await s.app.inject({ method: "GET", url: "/status" });
			expect(res.json()).toEqual({ state: "starting", checking: true });
			s.advance(10 * 60_000);
		}
		expect(s.scheduled).toHaveLength(0);
		expect(s.logs.filter((l) => l.includes("not bound into place"))).toEqual(
			[],
		);
		// the page says what is going on
		expect(LOCK_PAGE_HTML).toContain("s.checking");
		expect(LOCK_PAGE_HTML).toContain("file system");
	});

	test("when the check is over the wait for the binds starts from zero, and only then does the page give up (review m9)", async () => {
		let note: string | null = "checking 999";
		const s = setup({
			device: true,
			healthy: false,
			giveUpMs: 120_000,
			bindsUp: false,
			checking: () => note,
		});
		s.advance(3 * 3600_000);
		await s.app.inject({ method: "GET", url: "/status" });
		note = null;
		s.advance(60_000);
		expect(
			(await s.app.inject({ method: "GET", url: "/status" })).json(),
		).toEqual({ state: "starting" });
		s.advance(61_000);
		expect(
			(await s.app.inject({ method: "GET", url: "/status" })).json(),
		).toEqual({ state: "start-failed" });
	});

	test("only the exact note counts, and a stale one (older than a day: the check was killed) does not hold the page", async () => {
		for (const checking of [
			"checking",
			"checking abc",
			"checking 999\nmore",
			"<script>",
			`checking ${"9".repeat(20)}`,
			"checking 1", // 1 s after the epoch: the clock of this test is at 1000 s, and a day is 86400 s
		]) {
			const s = setup({
				device: true,
				healthy: false,
				giveUpMs: 120_000,
				bindsUp: false,
				checking,
			});
			s.advance(2 * 86_400_000);
			await s.app.inject({ method: "GET", url: "/status" });
			s.advance(121_000);
			expect(
				(await s.app.inject({ method: "GET", url: "/status" })).json(),
				checking,
			).toEqual({ state: "start-failed" });
		}
	});

	test("a lost source is reported at once, with the path, without waiting for the give-up time; the page does not end", async () => {
		const s = setup({
			device: true,
			healthy: false,
			bindsUp: false,
			failure: "missing source: /var/lib/neo /var/lib/docker\n",
		});
		const res = await s.app.inject({ method: "GET", url: "/status" });
		expect(res.json()).toEqual({
			state: "start-failed",
			detail: "missing source: /var/lib/neo /var/lib/docker",
		});
		s.advance(10 * 60_000);
		await s.app.inject({ method: "GET", url: "/status" });
		expect(s.scheduled).toHaveLength(0);
		expect(LOCK_PAGE_HTML).toContain("s.detail");
	});

	test("only a note in the exact shape is shown (it comes from a file): anything else is ignored", async () => {
		for (const failure of [
			"<script>alert(1)</script>",
			"missing source: /var/lib/neo\nsecond line",
			`missing source: ${"/a".repeat(400)}`,
			"missing source: relative/path",
			"",
		]) {
			const s = setup({ device: true, healthy: false, failure });
			const res = await s.app.inject({ method: "GET", url: "/status" });
			expect(res.json(), failure).toEqual({ state: "starting" });
		}
	});

	test("a healthy panel wins over an old note", async () => {
		const s = setup({
			device: true,
			healthy: true,
			failure: "missing source: /var/lib/neo",
		});
		expect(
			(await s.app.inject({ method: "GET", url: "/status" })).json(),
		).toEqual({ state: "ready" });
	});

	test("the binds come up late: the panel answers and the page ends as usual", async () => {
		let healthy = false;
		const s = setup({
			device: true,
			healthy: () => healthy,
			giveUpMs: 120_000,
			bindsUp: false,
		});
		await s.app.inject({ method: "GET", url: "/status" });
		s.advance(121_000);
		expect(
			(await s.app.inject({ method: "GET", url: "/status" })).json(),
		).toEqual({ state: "start-failed" });
		healthy = true;
		expect(
			(await s.app.inject({ method: "GET", url: "/status" })).json(),
		).toEqual({ state: "ready" });
		expect(s.scheduled).toHaveLength(1);
	});

	test("the binds are up but the panel is slow: it still ends after the wait", async () => {
		const s = setup({
			device: true,
			healthy: false,
			giveUpMs: 120_000,
			bindsUp: true,
		});
		await s.app.inject({ method: "GET", url: "/status" });
		s.advance(121_000);
		expect(
			(await s.app.inject({ method: "GET", url: "/status" })).json(),
		).toEqual({ state: "starting" });
		expect(s.scheduled).toHaveLength(1);
	});

	test("a locked page never ends", async () => {
		const s = setup({ device: false });
		for (let i = 0; i < 3; i++) {
			s.advance(10 * 60_000);
			await s.app.inject({ method: "GET", url: "/status" });
		}
		expect(s.scheduled).toHaveLength(0);
	});
});

describe("listener addresses", () => {
	const nic = (
		address: string,
		family: "IPv4" | "IPv6",
		internal = false,
	): NetworkInterfaceInfo =>
		({
			address,
			family,
			internal,
			netmask: "",
			mac: "",
			cidr: null,
		}) as NetworkInterfaceInfo;
	const ROUTE = [
		"Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT",
		"br0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
		"br0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0",
		"tailscale0\t00000000\t00000000\t0001\t0\t0\t5000\t00000000\t0\t0\t0",
	].join("\n");
	const IFS = {
		lo: [nic("127.0.0.1", "IPv4", true), nic("::1", "IPv6", true)],
		br0: [nic("192.168.1.5", "IPv4"), nic("fe80::1", "IPv6")],
		eth0: [nic("192.168.1.99", "IPv4")],
		tailscale0: [
			nic("100.64.0.7", "IPv4"),
			nic("fd7a:115c:a1e0::7", "IPv6"),
			nic("fe80::7", "IPv6"),
		],
		docker0: [nic("172.17.0.1", "IPv4")],
		virbr0: [nic("192.168.122.1", "IPv4")],
	};

	test("the default-route interface is the one with the lowest metric", () => {
		expect(defaultRouteInterface(ROUTE)).toBe("br0");
		expect(defaultRouteInterface("Iface\tDestination\n")).toBeNull();
	});

	test("LAN IPv4 of the default route plus tailscale0 IPv4 and IPv6; no loopback, link-local, docker or libvirt", () => {
		expect(resolveListenAddresses(IFS, ROUTE)).toEqual([
			"192.168.1.5",
			"100.64.0.7",
			"fd7a:115c:a1e0::7",
		]);
	});

	test("no tailscale0 yet: only the LAN address; no default route: only tailscale", () => {
		const { tailscale0: _t, ...noTs } = IFS;
		expect(resolveListenAddresses(noTs, ROUTE)).toEqual(["192.168.1.5"]);
		expect(resolveListenAddresses(IFS, "Iface\n")).toEqual([
			"100.64.0.7",
			"fd7a:115c:a1e0::7",
		]);
	});

	test("a wildcard never appears, whatever the interfaces say", () => {
		const addrs = resolveListenAddresses(
			{
				br0: [nic("0.0.0.0", "IPv4"), nic("192.168.1.5", "IPv4")],
				tailscale0: [nic("::", "IPv6")],
			},
			ROUTE,
		);
		expect(addrs).toEqual(["192.168.1.5"]);
		for (const a of addrs)
			expect(["0.0.0.0", "::", "::0", ""]).not.toContain(a);
	});
});

describe("listeners", () => {
	class FakeServer extends EventEmitter {
		listened: unknown[] = [];
		closed = false;
		listen(opts: unknown, cb?: () => void) {
			this.listened.push(opts);
			cb?.();
			return this;
		}
		close(cb?: () => void) {
			this.closed = true;
			cb?.();
			return this;
		}
	}

	function listeners(
		addresses: () => string[],
		tls: () => Promise<{ cert: Buffer; key: Buffer } | null>,
	) {
		const made: FakeServer[] = [];
		const logs: string[] = [];
		const l = createListeners({
			addresses,
			tls,
			handler: (() => {}) as never,
			port: 443,
			log: (x) => logs.push(x),
			createServer: () => {
				const s = new FakeServer();
				made.push(s);
				return s as unknown as Server;
			},
		});
		return { l, made, logs };
	}
	const TLS = { cert: Buffer.from("c"), key: Buffer.from("k") };

	test("one listener per address, each on exactly that host and never a wildcard", async () => {
		const { l, made } = listeners(
			() => ["192.168.1.5", "100.64.0.7"],
			async () => TLS,
		);
		await l.tick();
		await l.tick();
		expect(made).toHaveLength(2);
		const hosts = made.flatMap((s) =>
			s.listened.map((o) => (o as { host: string }).host),
		);
		expect(hosts.sort()).toEqual(["100.64.0.7", "192.168.1.5"]);
		for (const s of made) expect(s.listened[0]).toMatchObject({ port: 443 });
	});

	test("an address that is handed in as a wildcard or loopback is dropped", async () => {
		const { l, made } = listeners(
			() => ["0.0.0.0", "::", "127.0.0.1", "::1"],
			async () => TLS,
		);
		await l.tick();
		expect(made).toHaveLength(0);
	});

	test("missing TLS files: no listener at all, and no plain HTTP fallback", async () => {
		const { l, made, logs } = listeners(
			() => ["192.168.1.5"],
			async () => null,
		);
		await l.tick();
		await l.tick();
		expect(made).toHaveLength(0);
		expect(logs.filter((x) => x.includes("lock page stays down"))).toHaveLength(
			1,
		);
	});

	test("an address that appears later (tailscale0) is bound at a later tick; one that goes away is closed", async () => {
		let addrs = ["192.168.1.5"];
		const { l, made } = listeners(
			() => addrs,
			async () => TLS,
		);
		await l.tick();
		expect(made).toHaveLength(1);
		addrs = ["192.168.1.5", "100.64.0.7"];
		await l.tick();
		expect(made).toHaveLength(2);
		addrs = ["100.64.0.7"];
		await l.tick();
		expect(made[0]?.closed).toBe(true);
		expect(made[1]?.closed).toBe(false);
		expect(l.addresses()).toEqual(["100.64.0.7"]);
	});

	test("readTlsFiles: both files, or null", async () => {
		const dir = await mkdtemp(join(tmpdir(), "neo-unlock-tls-"));
		try {
			expect(await readTlsFiles(dir)).toBeNull();
			await writeFile(join(dir, "cert.pem"), "CERT");
			expect(await readTlsFiles(dir)).toBeNull();
			await writeFile(join(dir, "key.pem"), "KEY");
			const t = await readTlsFiles(dir);
			expect(t?.cert.toString()).toBe("CERT");
			expect(t?.key.toString()).toBe("KEY");
			await writeFile(join(dir, "key.pem"), "");
			expect(await readTlsFiles(dir)).toBeNull();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

// Final review M9: the lock page's app turns request logging off through Fastify's logController (the top-level `disableRequestLogging` is deprecated
// since Fastify 5.12 and goes in fastify@6; FSTDEP023). The default error handler would otherwise log request objects, and a body (a password) could be in one.
describe("no request logging on the lock page (final review M9)", () => {
	const logController = (app: ReturnType<typeof setup>["app"]) => {
		const key = Object.getOwnPropertySymbols(app).find(
			(s) => s.description === "fastify.logController",
		);
		if (!key) throw new Error("fastify has no logController any more");
		return (
			app as unknown as Record<
				symbol,
				{ isLogDisabled: (req: object) => boolean }
			>
		)[key];
	};

	test("the log controller of the app says: every request is a disabled one", () => {
		const { app } = setup();
		const controller = logController(app);
		expect(controller?.isLogDisabled({})).toBe(true);
		expect(controller?.isLogDisabled({ url: "/unlock", method: "POST" })).toBe(
			true,
		);
	});
	// Fastify prints its deprecation once per process, so a test cannot count on seeing it. The behaviour is what is pinned: when fastify@6 drops
	// the old option, a page that still passed it would answer false here.
});
