import { Duplex, PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import { createNetOps } from "../agent/net-ops.js";
import type { StreamStart } from "../agent/session.js";
import { HwCancelled, measureNetwork, type NetConn } from "./net.js";

// The measurement of box 1 against the real net.sink and net.source of the agent, joined by in-memory streams (no ssh, no process).

function pair(start: StreamStart, signal: AbortSignal): Duplex {
	const toAgent = new PassThrough();
	const fromAgent = new PassThrough();
	void start.run({ input: toAgent, output: fromAgent, signal });
	const stream = new Duplex({
		read() {
			fromAgent.resume();
		},
		write(chunk, _encoding, callback) {
			toAgent.write(chunk, (error) => callback(error ?? undefined));
		},
		final(callback) {
			toAgent.end(() => callback());
		},
		destroy(error, callback) {
			fromAgent.destroy();
			toAgent.destroy();
			callback(error);
		},
	});
	fromAgent.on("data", (chunk: Buffer) => {
		if (!stream.push(chunk)) fromAgent.pause();
	});
	fromAgent.on("end", () => stream.push(null));
	return stream;
}

function conn(now: () => number): NetConn {
	const ops = createNetOps({ now });
	return {
		stream: (async (
			op: "net.sink" | "net.source",
			args: { seconds: number },
			opts: { signal: AbortSignal },
		) => {
			const start =
				op === "net.sink"
					? await ops.sink(args, { signal: opts.signal })
					: await ops.source(args, { signal: opts.signal });
			return pair(start, opts.signal);
		}) as never,
	};
}

describe("measureNetwork", () => {
	test("counts what the box received and what it sent, each in its own time", async () => {
		// a clock that moves 1 ms on every look, so a "second" is 1000 looks and the test runs in a moment
		let t = 0;
		const now = () => (t += 1);
		const m = await measureNetwork(
			conn(now),
			1,
			new AbortController().signal,
			now,
		);
		expect(m.upBytes).toBeGreaterThan(0);
		expect(m.upBytes % (64 * 1024)).toBe(0);
		expect(m.downBytes).toBeGreaterThan(0);
		expect(m.upMs).toBeGreaterThanOrEqual(0);
		expect(m.downMs).toBeGreaterThanOrEqual(0);
	});

	test("an abort ends it as cancelled", async () => {
		const abort = new AbortController();
		let t = 0;
		const now = () => {
			t += 1;
			if (t > 50) abort.abort();
			return t;
		};
		await expect(
			measureNetwork(conn(now), 30, abort.signal, now),
		).rejects.toBeInstanceOf(HwCancelled);
	});

	test("a box that sends no count is UNAVAILABLE", async () => {
		const dumb: NetConn = {
			stream: (async () => {
				const stream = new PassThrough() as unknown as Duplex;
				setImmediate(() => stream.end());
				return stream;
			}) as never,
		};
		await expect(
			measureNetwork(
				dumb,
				1,
				new AbortController().signal,
				(() => {
					let t = 0;
					return () => (t += 600);
				})(),
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});
