import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { type EngineDeps, type EngineResult, runEngine } from "./engine.js";
import type { BurstOutcome } from "./ping-burst.js";
import { SEQUENCE, type SequenceStep } from "./sequence.js";

interface FakeOptions {
	/** Extra answer time of a download of that many bytes. */
	delayDown?: Record<number, number>;
	delayUp?: Record<number, number>;
	/** Answers the nth upload (1-based) with this status. */
	failUpload?: { nth: number; status: number };
	/** Answers every request with this status. */
	status?: number;
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0)) await fn();
});

/** A local stand-in for speed.cloudflare.com: `/__down?bytes=N` and `/__up`, with Server-Timing and the meta headers. */
async function startFake(o: FakeOptions = {}) {
	const requests: {
		method: string;
		url: string;
		referer: string | undefined;
	}[] = [];
	let uploads = 0;
	const server: Server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://x");
		requests.push({
			method: req.method ?? "",
			url: req.url ?? "",
			referer: req.headers.referer,
		});
		const meta = {
			"server-timing": "cfSpeedEdge;dur=0.5, cfSpeedWorker;dur=0.5",
			"cf-meta-ip": "192.0.2.10",
			colo: "FRA",
			city: "Cologne",
			country: "DE",
			asn: "64500",
			latitude: "50.93753",
			longitude: "6.96028",
		};
		const answer = (
			status: number,
			headers: Record<string, string>,
			body?: Buffer,
		) => {
			res.writeHead(status, headers);
			res.end(body);
		};
		if (o.status) return answer(o.status, {});
		if (url.pathname === "/__down") {
			const bytes = Number(url.searchParams.get("bytes"));
			// as the real edge: the largest downloads are refused without a Referer
			if (bytes >= 1e8 && req.headers.referer === undefined)
				return answer(403, {});
			// downloads of a real size take a few ms, as on a real line
			const wait = (bytes > 0 ? 12 : 0) + (o.delayDown?.[bytes] ?? 0);
			setTimeout(() => {
				res.writeHead(200, {
					...meta,
					"content-type": "application/octet-stream",
					"content-length": String(bytes),
				});
				res.end(Buffer.alloc(bytes));
			}, wait);
			return;
		}
		if (url.pathname === "/__up" && req.method === "POST") {
			uploads += 1;
			const nth = uploads;
			let size = 0;
			req.on("data", (c: Buffer) => {
				size += c.length;
			});
			req.on("end", () => {
				const wait = 12 + (o.delayUp?.[size] ?? 0);
				setTimeout(() => {
					if (o.failUpload && o.failUpload.nth === nth)
						return answer(o.failUpload.status, {});
					answer(200, { "server-timing": meta["server-timing"] });
				}, wait);
			});
			return;
		}
		answer(404, {});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	);
	const port = (server.address() as AddressInfo).port;
	return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

const result =
	(received = 98): (() => { done: Promise<BurstOutcome>; stop(): void }) =>
	() => ({
		done: Promise.resolve({ kind: "result", sent: 100, received }),
		stop() {},
	});

const SMALL: readonly SequenceStep[] = [
	{ dir: "down", bytes: 1e5, count: 1, bypassMinDuration: true },
	{ dir: "down", bytes: 1e5, count: 3 },
	{ dir: "up", bytes: 1e5, count: 3 },
	{ dir: "down", bytes: 1e6, count: 2 },
	{ dir: "up", bytes: 1e6, count: 2 },
];

function deps(baseUrl: string, over: Partial<EngineDeps> = {}) {
	const progress: Parameters<EngineDeps["onProgress"]>[0][] = [];
	const d: EngineDeps = {
		fetch,
		baseUrl,
		now: () => performance.now(),
		burst: result(),
		signal: new AbortController().signal,
		onProgress: (live) => progress.push(live),
		sequence: SMALL,
		...over,
	};
	return { d, progress };
}

const run = async (d: EngineDeps): Promise<EngineResult> => runEngine(d);

describe("a full run", () => {
	test("measures latency, both bandwidths, meta, bytes, loss and scores", async () => {
		const fake = await startFake({
			delayDown: { 1e6: 260 },
			delayUp: { 1e6: 260 },
		});
		const { d } = deps(fake.baseUrl);
		const r = await run(d);

		expect(r.status).toBe("ok");
		expect(r.error).toBeNull();
		expect(r.downBps).toBeGreaterThan(0);
		expect(r.upBps).toBeGreaterThan(0);

		// the warm-up is the first request and is not a latency point; then 20 idle probes
		expect(
			fake.requests.slice(0, 21).every((q) => q.url === "/__down?bytes=0"),
		).toBe(true);
		const idle = r.points?.latency.filter((p) => p.kind === "idle") ?? [];
		expect(idle).toHaveLength(20);
		expect(r.latencyMs).not.toBeNull();
		expect(r.jitterMs).not.toBeNull();

		// loaded probes are tagged by the set that ran
		const kinds = new Set((r.points?.latency ?? []).map((p) => p.kind));
		expect(kinds.has("down")).toBe(true);
		expect(kinds.has("up")).toBe(true);
		expect(r.latencyDownMs).not.toBeNull();
		expect(r.latencyUpMs).not.toBeNull();

		expect(r).toMatchObject({
			colo: "FRA",
			city: "Cologne",
			country: "DE",
			asn: "64500",
			publicIp: "192.0.2.10",
			ipVersion: 4,
			clientLat: 50.93753,
			clientLon: 6.96028,
		});

		// 1 + 3 downloads of 100 kB, 2 of 1 MB; 3 uploads of 100 kB, 2 of 1 MB
		expect(r.bytesDown).toBe(4 * 1e5 + 2 * 1e6);
		expect(r.bytesUp).toBe(3 * 1e5 + 2 * 1e6);
		const down = r.points?.bandwidth.filter((p) => p.dir === "down") ?? [];
		const up = r.points?.bandwidth.filter((p) => p.dir === "up") ?? [];
		expect(down).toHaveLength(6);
		expect(up).toHaveLength(5);
		expect(down[0]?.serverMs).toBeCloseTo(1, 5);

		// both bursts answered 98 of 100
		expect(r.points?.bursts).toEqual({
			idle: { sent: 100, received: 98 },
			loaded: { sent: 100, received: 98 },
		});
		expect(r.loss).toBeCloseTo(0.02, 10);
		expect(r.lossReason).toBeNull();
		expect(r.scores).not.toBeNull();
		expect(r.scores?.streaming).toBeGreaterThan(0);
	});

	test("progress labels name the phase and the size", async () => {
		const fake = await startFake();
		const { d, progress } = deps(fake.baseUrl);
		await run(d);
		const labels = progress.map((p) => p.label);
		expect(labels).toContain("Measuring latency");
		expect(labels).toContain("Measuring packet loss");
		expect(labels).toContain("Measuring download · 1 MB");
		expect(labels).toContain("Measuring download · 100 kB");
		expect(labels).toContain("Measuring upload · 1 MB");
		expect(progress.at(-1)?.phase).toBe("done");
		// the points so far grow
		const counts = progress.map((p) => p.points.bandwidth.length);
		expect(counts[counts.length - 1]).toBe(11);
		expect(counts).toEqual([...counts].sort((a, b) => a - b));
	});
});

describe("the finish rule", () => {
	test("a 10 MB download that lasts over a second skips the larger downloads", async () => {
		const fake = await startFake({ delayDown: { 1e7: 1100 } });
		const { d } = deps(fake.baseUrl, {
			sequence: [
				{ dir: "down", bytes: 1e5, count: 1, bypassMinDuration: true },
				{ dir: "down", bytes: 1e7, count: 1 },
				{ dir: "up", bytes: 1e5, count: 1 },
				{ dir: "down", bytes: 2.5e7, count: 1 },
				{ dir: "down", bytes: 1e8, count: 1 },
				{ dir: "down", bytes: 2.5e8, count: 1 },
				{ dir: "up", bytes: 1e6, count: 1 },
			],
		});
		const r = await run(d);
		const sizes = fake.requests
			.map((q) => /bytes=(\d+)/.exec(q.url)?.[1])
			.filter((b) => b && b !== "0");
		expect(sizes).toEqual(["100000", "10000000"]);
		// the other direction goes on
		expect(fake.requests.filter((q) => q.method === "POST")).toHaveLength(2);
		expect(r.status).toBe("ok");
	});

	test("a set whose requests all stay under a second does not finish the direction", async () => {
		const fake = await startFake({ delayDown: { 1e7: 900 } });
		const { d } = deps(fake.baseUrl, {
			sequence: [
				{ dir: "down", bytes: 1e7, count: 1 },
				{ dir: "down", bytes: 2.5e7, count: 1 },
			],
		});
		await run(d);
		const sizes = fake.requests
			.map((q) => /bytes=(\d+)/.exec(q.url)?.[1])
			.filter((b) => b && b !== "0");
		expect(sizes).toEqual(["10000000", "25000000"]);
	});

	test("the first, estimating request does not finish a direction", async () => {
		const fake = await startFake({ delayDown: { 1e5: 1100 } });
		const { d } = deps(fake.baseUrl, {
			sequence: [
				{ dir: "down", bytes: 1e5, count: 1, bypassMinDuration: true },
				{ dir: "down", bytes: 1e6, count: 1 },
			],
		});
		await run(d);
		expect(fake.requests.some((q) => q.url === "/__down?bytes=1000000")).toBe(
			true,
		);
	});
});

describe("errors", () => {
	test("a 429 on the first upload keeps the download and says what happened", async () => {
		const fake = await startFake({ failUpload: { nth: 1, status: 429 } });
		const { d } = deps(fake.baseUrl);
		const r = await run(d);
		expect(r.status).toBe("partial");
		expect(r.error).toBe("Cloudflare refused the request (429)");
		expect(r.downBps).toBeGreaterThan(0);
		expect(r.upBps).toBeNull();
		expect(r.latencyMs).not.toBeNull();
	});

	test("403 reads the same, any other failure says what Cloudflare answered", async () => {
		const a = await startFake({ failUpload: { nth: 1, status: 403 } });
		expect((await run(deps(a.baseUrl).d)).error).toBe(
			"Cloudflare refused the request (403)",
		);
		const b = await startFake({ failUpload: { nth: 1, status: 503 } });
		expect((await run(deps(b.baseUrl).d)).error).toBe(
			"Cloudflare answered 503",
		);
	});

	test("nothing listening: failed, no internet connection", async () => {
		const probe = await startFake();
		const dead = probe.baseUrl;
		await cleanup.pop()?.();
		const { d } = deps(dead);
		const r = await run(d);
		expect(r.status).toBe("failed");
		expect(r.error).toBe("No internet connection");
		expect(r.downBps).toBeNull();
		expect(r.latencyMs).toBeNull();
		expect(r.scores).toBeNull();
	});

	test("an error on the very first answer is failed with its line", async () => {
		const fake = await startFake({ status: 429 });
		const r = await run(deps(fake.baseUrl).d);
		expect(r.status).toBe("failed");
		expect(r.error).toBe("Cloudflare refused the request (429)");
	});

	test("the outer signal aborting mid-run ends it with the three-minute line and keeps what was measured", async () => {
		const fake = await startFake({ delayDown: { 1e6: 3000 } });
		const controller = new AbortController();
		const { d } = deps(fake.baseUrl, { signal: controller.signal });
		setTimeout(() => controller.abort(), 700);
		const started = Date.now();
		const r = await run(d);
		expect(Date.now() - started).toBeLessThan(2500);
		expect(r.status).toBe("partial");
		expect(r.error).toBe("The test took longer than 3 minutes");
		expect(r.latencyMs).not.toBeNull();
	});

	test("a request over its time limit is a timeout", async () => {
		const fake = await startFake({ delayDown: { 1e6: 2000 } });
		const { d } = deps(fake.baseUrl, { requestTimeoutMs: 200 });
		const r = await run(d);
		expect(r.status).toBe("partial");
		expect(r.error).toBe("A request timed out after 30 s");
	});

	test("text from the far side never reaches the error", async () => {
		const fake = await startFake({ status: 500 });
		const r = await run(deps(fake.baseUrl).d);
		expect(r.error).toBe("Cloudflare answered 500");
	});
});

describe("packet loss", () => {
	test("unavailable bursts leave loss null with the reason", async () => {
		const fake = await startFake();
		const { d } = deps(fake.baseUrl, {
			burst: () => ({
				done: Promise.resolve({
					kind: "unavailable",
					why: "This host cannot send pings",
				}),
				stop() {},
			}),
		});
		const r = await run(d);
		expect(r.status).toBe("ok");
		expect(r.loss).toBeNull();
		expect(r.lossReason).toBe("This host cannot send pings");
		expect(r.points?.bursts).toEqual({ idle: null, loaded: null });
		expect(r.downBps).toBeGreaterThan(0);
	});

	test("only one burst with a result counts, and the loaded one is stopped when the sets end", async () => {
		const fake = await startFake();
		let started = 0;
		let stops = 0;
		const { d } = deps(fake.baseUrl, {
			burst: () => {
				started += 1;
				const first = started === 1;
				let release: (o: BurstOutcome) => void = () => {};
				const done = first
					? Promise.resolve<BurstOutcome>({
							kind: "result",
							sent: 100,
							received: 100,
						})
					: new Promise<BurstOutcome>((r) => {
							release = r;
						});
				return {
					done,
					stop() {
						stops += 1;
						release({ kind: "result", sent: 40, received: 38 });
					},
				};
			},
		});
		const r = await run(d);
		expect(started).toBe(2);
		expect(stops).toBe(1);
		expect(r.points?.bursts.loaded).toEqual({ sent: 40, received: 38 });
		expect(r.loss).toBeCloseTo(2 / 140, 3);
	});

	test("an aborted run stops the loaded burst at once, not after the requests have unwound", async () => {
		const fake = await startFake({ delayDown: { 1e6: 3000 } });
		const controller = new AbortController();
		let started = 0;
		let stops = 0;
		const { d } = deps(fake.baseUrl, {
			signal: controller.signal,
			burst: () => {
				started += 1;
				const first = started === 1;
				return {
					done: Promise.resolve<BurstOutcome>({
						kind: "result",
						sent: first ? 100 : 40,
						received: first ? 100 : 40,
					}),
					stop() {
						stops += 1;
					},
				};
			},
		});
		const running = run(d);
		while (started < 2) await new Promise((r) => setTimeout(r, 10));
		expect(stops).toBe(0);
		controller.abort();
		// synchronously: the listener, not the end of the run
		expect(stops).toBe(1);
		await running;
	});

	test("no loaded burst is started when ping is not available for the idle one", async () => {
		const fake = await startFake();
		let started = 0;
		const { d } = deps(fake.baseUrl, {
			burst: () => {
				started += 1;
				return {
					done: Promise.resolve<BurstOutcome>({
						kind: "unavailable",
						why: "This host cannot send pings",
					}),
					stop() {},
				};
			},
		});
		await run(d);
		expect(started).toBe(1);
	});
});

describe("Cloudflare's edge", () => {
	test("a full run with the default sequence sends the Referer on every request and ends ok", async () => {
		const fake = await startFake();
		const { d } = deps(fake.baseUrl, { sequence: SEQUENCE });
		const r = await run(d);
		expect(r.error).toBeNull();
		expect(r.status).toBe("ok");
		expect(fake.requests.some((q) => q.url === "/__down?bytes=250000000")).toBe(
			true,
		);
		for (const q of fake.requests)
			expect(q.referer).toBe("https://speed.cloudflare.com/");
	}, 120_000);
});
