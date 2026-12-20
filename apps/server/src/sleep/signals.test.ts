import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { ActivityRow, ActivitySnapshot } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { AccessLog, StackUsage } from "./signals.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const clean of cleanups.splice(0)) await clean();
});

const until = async (ok: () => boolean) => {
	for (let i = 0; i < 200 && !ok(); i++)
		await new Promise((r) => setTimeout(r, 10));
	expect(ok()).toBe(true);
};

describe("the access log of Caddy", () => {
	const setup = async () => {
		const dir = mkdtempSync("/tmp/neo-al-");
		const seen: [string, number][] = [];
		let at = 1000;
		const log = new AccessLog({
			port: 0,
			heartbeat: join(dir, "beat.sock"),
			now: () => at,
			onRequest: (host, status) => seen.push([host, status]),
		});
		await log.listen();
		const sender = createSocket("udp4");
		cleanups.push(
			() => log.close(),
			() => sender.close(),
			() => rmSync(dir, { recursive: true, force: true }),
		);
		// one datagram per log line, as Caddy writes them
		const write = (text: string) =>
			new Promise<void>((resolve) => {
				sender.send(text, log.port, "127.0.0.1", () => resolve());
			});
		return {
			dir,
			log,
			seen,
			write,
			advance: (ms: number) => {
				at += ms;
			},
		};
	};
	const line = (host: string, status = 200) =>
		`${JSON.stringify({ ts: 1, request: { host }, status })}\n`;

	test("reports the host (without port, lower case) and status of each line", async () => {
		const { seen, write } = await setup();
		await write(line("App.Example.com:443"));
		await write("not json\n");
		await write('{"ts":1}\n');
		await write(line("b.test", 403));
		await until(() => seen.length === 2);
		expect(seen).toEqual([
			["app.example.com", 200],
			["b.test", 403],
		]);
	});

	test("is healthy only while Caddy's answers to the heartbeat arrive: a silent log counts as activity", async () => {
		const { dir, log, seen, write, advance } = await setup();
		expect(log.healthy()).toBe(false);
		// Caddy answers the heartbeat and logs it
		const caddy = createServer((req, res) => {
			res.writeHead(204).end();
			void write(line(req.headers.host ?? "", 204));
		});
		await new Promise<void>((resolve) =>
			caddy.listen(join(dir, "beat.sock"), resolve),
		);
		cleanups.push(() => caddy.close());
		log.beat();
		await until(() => log.healthy());
		expect(seen).toEqual([]);
		advance(3 * 60_000);
		expect(log.healthy()).toBe(false);
	});

	test("a heartbeat line nobody asked for does not make a dead log look alive, and is not a request either", async () => {
		const { dir, log, seen, write } = await setup();
		await write(line("neo-heartbeat"));
		await write(line("neo-heartbeat-0123456789abcdef"));
		await write(line("after.test"));
		await until(() => seen.length === 1);
		expect(seen).toEqual([["after.test", 200]]);
		expect(log.healthy()).toBe(false);
		// only the host of a ping neo sent (random for each ping, said only to Caddy) counts, and only once
		let said = "";
		const caddy = createServer((req, res) => {
			said = req.headers.host ?? "";
			res.writeHead(204).end();
		});
		await new Promise<void>((resolve) =>
			caddy.listen(join(dir, "beat.sock"), resolve),
		);
		cleanups.push(() => caddy.close());
		log.beat();
		await until(() => said !== "");
		await write(line(said, 204));
		await until(() => log.healthy());
		expect(said).toMatch(/^neo-heartbeat-[0-9a-f]{16,}$/);
	});

	test("a used heartbeat cannot be replayed", async () => {
		const { dir, log, write, advance } = await setup();
		let said = "";
		const caddy = createServer((req, res) => {
			said = req.headers.host ?? "";
			res.writeHead(204).end();
		});
		await new Promise<void>((resolve) =>
			caddy.listen(join(dir, "beat.sock"), resolve),
		);
		cleanups.push(() => caddy.close());
		log.beat();
		await until(() => said !== "");
		await write(line(said, 204));
		await until(() => log.healthy());
		advance(3 * 60_000);
		expect(log.healthy()).toBe(false);
		await write(line(said, 204));
		await new Promise((r) => setTimeout(r, 100));
		expect(log.healthy()).toBe(false);
	});

	test("takes a free port when the one asked for is held by another program, and says so", async () => {
		const holder = createSocket("udp4");
		await new Promise<void>((resolve) =>
			holder.bind(0, "127.0.0.1", () => resolve()),
		);
		const taken = holder.address().port;
		const log = new AccessLog({
			port: taken,
			heartbeat: "/nonexistent/beat.sock",
			now: () => 0,
			onRequest: () => {},
		});
		cleanups.push(
			() => log.close(),
			() => holder.close(),
		);
		await log.listen();
		expect(log.port).toBeGreaterThan(0);
		expect(log.port).not.toBe(taken);
		expect(log.movedFrom).toBe(taken);
	});

	test("a datagram too long to be a log line is dropped", async () => {
		const { seen, write } = await setup();
		await write(`${"x".repeat(60_000)}\n`);
		await write(line("after.test"));
		await until(() => seen.length === 1);
	});
});

describe("network and CPU of a stack", () => {
	const row = (over: Partial<ActivityRow>): ActivityRow =>
		({
			kind: "container",
			id: "web-1",
			name: "web-1",
			stack: "web",
			cpuPct: 0,
			netRxBps: 0,
			netTxBps: 0,
			...over,
		}) as ActivityRow;
	const world = () => {
		const w = {
			at: 0,
			rows: [row({})],
			running: ["web"],
			docker: { ok: true, reason: null as string | null },
		};
		const usage = new StackUsage({
			now: () => w.at,
			collect: async () =>
				({
					at: w.at,
					hostCpuCount: 4,
					rows: w.rows,
					sources: { docker: w.docker },
				}) as unknown as ActivitySnapshot,
			containers: async () =>
				w.running.map((project) => ({ project, state: "running" })) as never,
		});
		const run = async (samples: number) => {
			for (let i = 0; i < samples; i++) {
				w.at += 30_000;
				await usage.sample();
			}
		};
		return { w, usage, run };
	};

	test("counts as busy until five minutes are covered by readings", async () => {
		const { usage, run } = world();
		await run(5);
		expect(usage.busy("web")).toBe(true);
		await run(6);
		expect(usage.busy("web")).toBe(false);
	});

	test("over 64 KB in five minutes is activity, less is not", async () => {
		const { w, usage, run } = world();
		await run(11);
		w.rows = [row({ netRxBps: 100, netTxBps: 100 })];
		await run(11);
		// 200 B/s for 300 s is 60 000 bytes
		expect(usage.busy("web")).toBe(false);
		w.rows = [row({ netRxBps: 250 })];
		await run(11);
		expect(usage.busy("web")).toBe(true);
	});

	test("over 5 % of one core on average is activity", async () => {
		const { w, usage, run } = world();
		// 1 % of a 4-core host is 4 % of one core
		w.rows = [row({ cpuPct: 1 })];
		await run(11);
		expect(usage.busy("web")).toBe(false);
		w.rows = [row({ cpuPct: 2 })];
		await run(11);
		expect(usage.busy("web")).toBe(true);
	});

	test("says which signal keeps a stack awake: measuring, network or CPU", async () => {
		const { w, usage, run } = world();
		expect(usage.why("web")).toBe("measuring");
		await run(11);
		expect(usage.why("web")).toBeNull();
		w.rows = [row({ netRxBps: 250 })];
		await run(11);
		expect(usage.why("web")).toBe("network");
		w.rows = [row({ cpuPct: 2 })];
		await run(11);
		expect(usage.why("web")).toBe("cpu");
	});

	test("a missing reading counts as activity: no Docker, no network numbers, or a container without a row", async () => {
		for (const spoil of ["down", "partial", "container"]) {
			const { w, usage, run } = world();
			await run(11);
			if (spoil === "down") w.docker = { ok: false, reason: "down" };
			if (spoil === "partial") w.docker = { ok: true, reason: "no stats" };
			if (spoil === "container") w.running = ["web", "web"];
			await run(1);
			expect([spoil, usage.busy("web")]).toEqual([spoil, true]);
		}
	});

	test("a long gap between readings starts the five minutes again", async () => {
		const { w, usage, run } = world();
		await run(11);
		w.at += 10 * 60_000;
		await run(1);
		expect(usage.busy("web")).toBe(true);
	});
});
