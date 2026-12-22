import { type IncomingHttpHeaders, request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Demand, SleepRecord, WakePolicy } from "./engine.js";
import { createWaker, type WakerDeps, type WakeTarget } from "./waker.js";

const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
	vi.useRealTimers();
});

/**
 * The rate cap counts per calendar second (Math.floor(Date.now() / 1000)), so a burst that straddles a second boundary is
 * counted twice. A test that asserts the cap holds the date in the middle of a second (only Date: the timers, the sockets and
 * the hold delays stay real) and moves it by hand where it wants a new second.
 */
const freezeDate = (isoMiddleOfASecond = "2026-01-01T12:00:00.500Z") => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(isoMiddleOfASecond));
};

async function setup(
	policy: WakePolicy = "auto",
	extra: Partial<WakerDeps> = {},
) {
	const state = {
		policy,
		record: { state: "asleep", lastError: null } as SleepRecord,
		demands: [] as [string, string][],
		/** What the next demand answers; a function for a new promise each time. */
		answer: (() => Promise.resolve(true)) as () => Demand,
		typical: null as number | null,
	};
	const target: WakeTarget = {
		name: "immich <&>",
		ignore: ["/health"],
		get policy() {
			return state.policy;
		},
		sleeper: {
			record: state.record,
			demand: (slot, tier) => {
				state.demands.push([slot, tier]);
				return state.answer();
			},
		},
		typicalMs: () => state.typical,
	};
	const server = createWaker({
		target: (slot) => (slot === "private:web" ? target : null),
		pageAfterMs: 60,
		holdMs: 150,
		busyPollMs: 10,
		maxWaiting: 3,
		...extra,
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	closers.push(() => {
		server.closeAllConnections();
		server.close();
	});
	const port = (server.address() as AddressInfo).port;
	const ask = (
		path = "/",
		headers: Record<string, string> = {},
		method = "GET",
	) =>
		new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>(
			(resolve, reject) => {
				const req = request(
					{
						host: "127.0.0.1",
						port,
						path: `/wake${path}`,
						agent: false,
						headers: {
							"x-neo-wake": "private:web",
							"x-neo-wake-tier": "internal",
							"x-neo-wake-method": method,
							"x-neo-wake-client": "192.168.1.9",
							host: "immich.lab.test",
							...headers,
						},
					},
					(res) => {
						let body = "";
						res.on("data", (c) => {
							body += c;
						});
						res.on("end", () =>
							resolve({
								status: res.statusCode ?? 0,
								headers: res.headers,
								body,
							}),
						);
					},
				);
				req.on("error", reject);
				req.end();
			},
		);
	const browser = { accept: "text/html,*/*", "sec-fetch-mode": "navigate" };
	return { state, ask, browser };
}

const never = () => new Promise<boolean>(() => {});
const proceed = (r: { status: number; headers: IncomingHttpHeaders }) =>
	r.status === 200 && r.headers["x-neo-proceed"] === "1";

describe("the waker", () => {
	test("says proceed once the stack is up, and only then", async () => {
		const { state, ask } = await setup();
		expect(proceed(await ask("/api"))).toBe(true);
		expect(state.demands).toEqual([["private:web", "lan"]]);
		state.answer = () => "awake";
		expect(proceed(await ask("/api"))).toBe(true);
	});

	test("an unknown or missing slot is 404 and wakes nothing", async () => {
		const { state, ask } = await setup();
		for (const slot of ["private:other", ""]) {
			const answer = await ask("/", { "x-neo-wake": slot });
			expect([answer.status, proceed(answer)]).toEqual([404, false]);
		}
		expect(state.demands).toEqual([]);
	});

	test("the source tier comes from the gateway: a tailnet client is tailnet, a public route keeps its tier", async () => {
		const { state, ask } = await setup();
		await ask("/", { "x-neo-wake-client": "100.101.1.2" });
		await ask("/", { "x-neo-wake-tier": "public-access" });
		expect(state.demands.map((d) => d[1])).toEqual([
			"tailnet",
			"public-access",
		]);
	});

	test("robots, probes and ignored paths are answered without waking", async () => {
		const { state, ask } = await setup();
		const robots = await ask("/robots.txt");
		expect([robots.status, robots.body]).toEqual([
			200,
			"User-agent: *\nDisallow: /\n",
		]);
		expect((await ask("/favicon.ico")).status).toBe(204);
		expect((await ask("/.well-known/caldav")).status).toBe(404);
		expect((await ask("/health")).status).toBe(204);
		expect((await ask("/x", { "sec-purpose": "prefetch" })).status).toBe(204);
		expect(state.demands).toEqual([]);
	});

	test("a slow wake shows a browser the waiting page with the app's name, escaped, and the usual time", async () => {
		const { state, ask, browser } = await setup();
		state.answer = never;
		state.typical = 14_200;
		const page = await ask("/album/7", browser);
		expect(page.status).toBe(503);
		expect(page.headers["cache-control"]).toBe("no-store");
		expect(page.headers["content-type"]).toContain("text/html");
		expect(page.body).toContain("Waking immich &lt;&amp;&gt;");
		expect(page.body).not.toContain("immich <&>");
		expect(page.body).toContain("Usually about 14 s");
		expect(page.body).toContain("<progress");
		expect(page.body).toContain("/.wake/status");
		expect(page.body).toMatch(/<noscript><meta http-equiv="refresh"/);
		// the script is allowed by its hash, nothing else runs
		expect(page.headers["content-security-policy"]).toMatch(
			/default-src 'none';.*script-src 'sha256-[A-Za-z0-9+/=]+'; connect-src 'self'/,
		);
		expect(page.body).not.toMatch(/version|192\.168|\/docker/i);
	});

	test("what is not a browser navigation is held to the limit, then 503 with Retry-After", async () => {
		const { state, ask, browser } = await setup();
		state.answer = never;
		const started = Date.now();
		const api = await ask("/api", { accept: "application/json" });
		expect(Date.now() - started).toBeGreaterThanOrEqual(140);
		expect([api.status, api.headers["retry-after"]]).toEqual([503, "10"]);
		const ws = await ask("/live", { "x-neo-wake-upgrade": "websocket" });
		expect([ws.status, ws.headers["retry-after"]]).toEqual([503, "2"]);
		const form = await ask("/form", browser, "POST");
		expect(form.body).not.toContain("<progress");
		expect(form.status).toBe(503);
	});

	test("a failed wake is told to a waiting browser", async () => {
		const { state, ask, browser } = await setup();
		state.answer = () => {
			state.record.lastError = "The app did not answer.";
			return Promise.resolve(false);
		};
		const page = await ask("/", browser);
		expect(page.status).toBe(503);
		expect(page.body).toContain("Couldn&#39;t wake immich");
		expect(page.body).toContain("The owner has been notified");
		expect(page.body).not.toContain("did not answer.");
		const api = await ask("/api");
		expect(api.status).toBe(503);
	});

	test("a public visitor never sees the stack's name or anything of neod, on any page", async () => {
		const pages: string[] = [];
		for (const tier of ["public", "public-access"]) {
			const headers = {
				...{ accept: "text/html,*/*" },
				"x-neo-wake-tier": tier,
			};
			const waiting = await setup("auto");
			waiting.state.answer = never;
			pages.push((await waiting.ask("/", headers)).body);
			const failed = await setup("auto");
			failed.state.answer = () => {
				failed.state.record.lastError = "x";
				return Promise.resolve(false);
			};
			pages.push((await failed.ask("/", headers)).body);
			const click = await setup("click");
			pages.push((await click.ask("/", headers)).body);
			pages.push((await click.ask("/.wake/status", headers)).body);
		}
		expect(pages[0]).toContain("Waking the application…");
		expect(pages[1]).toContain("Couldn&#39;t wake the application");
		expect(pages[2]).toContain("The application is asleep");
		for (const body of pages) expect(body).not.toMatch(/immich|neo/i);
		// the same pages call the app by its name on the owner's own networks
		const lan = await setup("click");
		expect((await lan.ask("/", { accept: "text/html,*/*" })).body).toContain(
			"immich &lt;&amp;&gt; is asleep",
		);
	});

	test("a wake that somebody else cancelled is asked again", async () => {
		const { state, ask } = await setup();
		let calls = 0;
		state.answer = () => (++calls === 1 ? Promise.resolve(false) : "awake");
		expect(proceed(await ask("/api"))).toBe(true);
	});

	test("while a job holds the stack it is asked again until it can", async () => {
		const { state, ask } = await setup();
		let calls = 0;
		state.answer = () => (++calls < 4 ? "busy" : "awake");
		expect(proceed(await ask("/api"))).toBe(true);
		expect(calls).toBe(4);
	});

	test("too many wakes: 503 with Retry-After 300", async () => {
		const { state, ask, browser } = await setup();
		state.answer = () => "limited";
		for (const headers of [browser, {}]) {
			const answer = await ask("/", headers);
			expect([answer.status, answer.headers["retry-after"]]).toEqual([
				503,
				"300",
			]);
		}
	});

	test("a flood on a sleeping URL is answered by the waker alone: past the rate cap, neod's state machine is not asked", async () => {
		freezeDate();
		const { state, ask } = await setup("auto", { maxPerSecond: 5 });
		state.answer = () => "awake";
		const answers = await Promise.all(
			Array.from({ length: 40 }, () => ask("/api")),
		);
		// One second, so exactly the cap: 5 asked neod, 35 were answered by the waker alone.
		expect(state.demands.length).toBe(5);
		expect(answers.filter(proceed).length).toBe(5);
		const refused = answers.filter((a) => !proceed(a));
		expect(refused.length).toBe(35);
		for (const answer of refused) {
			expect(answer.status).toBe(503);
			expect(answer.headers["retry-after"]).toBeDefined();
		}
	});

	test("the cap is per calendar second: the next second starts a new count", async () => {
		freezeDate();
		const { state, ask } = await setup("auto", { maxPerSecond: 5 });
		state.answer = () => "awake";
		const burst = () =>
			Promise.all(Array.from({ length: 12 }, () => ask("/api")));
		expect((await burst()).filter(proceed).length).toBe(5);
		vi.setSystemTime(new Date("2026-01-01T12:00:01.500Z"));
		expect((await burst()).filter(proceed).length).toBe(5);
		expect(state.demands.length).toBe(10);
	});

	test("a flood from the public does not refuse the owner's LAN requests to the same stack", async () => {
		freezeDate();
		const { state, ask } = await setup("auto", { maxPerSecond: 5 });
		state.answer = () => "awake";
		const flood = await Promise.all(
			Array.from({ length: 30 }, () =>
				ask("/api", { "x-neo-wake-tier": "public" }),
			),
		);
		// The cap is 5 for the public tier in this second: 25 refused, and the LAN tier has its own count.
		expect(flood.filter((a) => !proceed(a)).length).toBe(25);
		for (let i = 0; i < 3; i++) expect(proceed(await ask("/api"))).toBe(true);
	});

	test("the status poll and a stack that is up are not counted by the cap", async () => {
		const { state, ask } = await setup("auto", { maxPerSecond: 2 });
		for (let i = 0; i < 10; i++)
			expect((await ask("/.wake/status")).status).toBe(200);
		state.record.state = "awake";
		for (let i = 0; i < 10; i++) expect(proceed(await ask("/api"))).toBe(true);
	});

	test("only so many requests are held for one stack", async () => {
		const { state, ask } = await setup();
		state.answer = never;
		const all = await Promise.all([1, 2, 3, 4, 5].map(() => ask("/api")));
		expect(all.filter((a) => a.body.includes("try again"))).toHaveLength(5);
		expect(all.filter((a) => a.headers["retry-after"] === "10")).toHaveLength(
			5,
		);
		expect(state.demands).toHaveLength(3);
	});

	test("wake policy never and browser-only", async () => {
		const { state, ask, browser } = await setup("never");
		expect((await ask("/", browser)).status).toBe(503);
		state.policy = "browser";
		expect((await ask("/api")).status).toBe(503);
		expect(state.demands).toEqual([]);
		expect(proceed(await ask("/", browser))).toBe(true);
	});

	test("click: a browser is asked to press Start; only a same-origin start wakes, also from a browser without Sec-Fetch", async () => {
		const { state, ask, browser } = await setup("click");
		state.answer = never;
		const prompt = await ask("/", browser);
		expect(prompt.status).toBe(503);
		expect(prompt.body).toContain("Start");
		expect((await ask("/api")).status).toBe(503);
		const start = "/.wake/start";
		for (const headers of [
			{ "sec-fetch-site": "same-origin" },
			{ "x-wake-start": "1", "sec-fetch-site": "cross-site" },
			{ "x-wake-start": "1", origin: "https://evil.example" },
			{ "x-wake-start": "1" },
		] as Record<string, string>[])
			expect((await ask(start, headers, "POST")).status).toBe(404);
		expect((await ask(start, { "x-wake-start": "1" })).status).toBe(404);
		expect(state.demands).toEqual([]);
		for (const headers of [
			{ "x-wake-start": "1", "sec-fetch-site": "same-origin" },
			{ "x-wake-start": "1", origin: "https://immich.lab.test" },
		] as Record<string, string>[])
			expect((await ask(start, headers, "POST")).status).toBe(202);
		expect(state.demands).toHaveLength(2);
	});

	test("status tells the waiting page the state, and nothing wakes", async () => {
		const { state, ask } = await setup();
		state.record.state = "waking";
		const answer = await ask("/.wake/status");
		expect(JSON.parse(answer.body)).toEqual({
			wake: true,
			state: "waking",
			failed: false,
		});
		state.record.state = "asleep";
		state.record.lastError = "x";
		expect(JSON.parse((await ask("/.wake/status")).body).failed).toBe(true);
		expect(state.demands).toEqual([]);
	});
});
