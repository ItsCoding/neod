import { PassThrough } from "node:stream";
import { NetTestCount } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createNetOps } from "./net-ops.js";
import { createAgentOps } from "./ops.js";

const io = (signal = new AbortController().signal) => ({
	input: new PassThrough(),
	output: new PassThrough(),
	signal,
});

describe("net.sink", () => {
	test("counts the bytes box 1 sends and says what it counted when box 1 ends its side", async () => {
		let t = 1000;
		const ops = createNetOps({ now: () => (t += 250) });
		const start = await ops.sink(
			{ seconds: 5 },
			{ signal: new AbortController().signal },
		);
		expect(start.result).toEqual({ ready: true });
		const streams = io();
		const done = start.run(streams);
		streams.input.write(Buffer.alloc(1000));
		streams.input.write(Buffer.alloc(2000));
		await new Promise((r) => setImmediate(r));
		streams.input.end();
		await done;
		const line = (streams.output.read() as Buffer).toString("utf8");
		const count = NetTestCount.parse(JSON.parse(line));
		expect(count.bytes).toBe(3000);
		expect(count.ms).toBeGreaterThan(0);
	});

	test("an empty stream counts nothing", async () => {
		const ops = createNetOps();
		const start = await ops.sink(
			{ seconds: 1 },
			{ signal: new AbortController().signal },
		);
		const streams = io();
		const done = start.run(streams);
		streams.input.end();
		await done;
		const count = NetTestCount.parse(
			JSON.parse((streams.output.read() as Buffer).toString("utf8")),
		);
		expect(count).toEqual({ bytes: 0, ms: 0 });
	});

	test("an abort ends the count with what has arrived", async () => {
		const ops = createNetOps();
		const abort = new AbortController();
		const start = await ops.sink({ seconds: 30 }, { signal: abort.signal });
		const streams = io(abort.signal);
		const done = start.run(streams);
		streams.input.write(Buffer.alloc(500));
		await new Promise((r) => setTimeout(r, 20));
		abort.abort();
		await done;
		const count = NetTestCount.parse(
			JSON.parse((streams.output.read() as Buffer).toString("utf8")),
		);
		expect(count.bytes).toBe(500);
	});

	test("seconds is limited", () => {
		const { defs } = createAgentOps({
			info: async () => {
				throw new Error("unused");
			},
			now: () => 0,
		});
		expect(defs["net.sink"].args.safeParse({ seconds: 0 }).success).toBe(false);
		expect(defs["net.sink"].args.safeParse({ seconds: 31 }).success).toBe(
			false,
		);
		expect(
			defs["net.source"].args.safeParse({ seconds: 10, cmd: "x" }).success,
		).toBe(false);
	});
});

describe("net.source", () => {
	test("sends random bytes until its time is up and then ends", async () => {
		let t = 0;
		const ops = createNetOps({ now: () => (t += 100) });
		const start = await ops.source(
			{ seconds: 1 },
			{ signal: new AbortController().signal },
		);
		expect(start.result).toEqual({ ready: true });
		const streams = io();
		let got = 0;
		streams.output.on("data", (chunk: Buffer) => {
			got += chunk.length;
		});
		await start.run(streams);
		expect(got).toBeGreaterThan(0);
		expect(got % (64 * 1024)).toBe(0);
	});

	test("stops at once when the session is gone", async () => {
		const ops = createNetOps();
		const abort = new AbortController();
		abort.abort();
		const start = await ops.source({ seconds: 30 }, { signal: abort.signal });
		const streams = io(abort.signal);
		streams.output.on("data", () => {});
		await start.run(streams);
	});
});
