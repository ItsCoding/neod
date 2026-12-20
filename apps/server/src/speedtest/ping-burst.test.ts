import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import { PING_BIN } from "../connectivity/probes.js";
import { BURST_ARGV, type SpawnLike, startBurst } from "./ping-burst.js";

class FakeChild extends EventEmitter {
	stdout = new PassThrough();
	stderr = new PassThrough();
	killed: string[] = [];
	kill(signal?: string): boolean {
		this.killed.push(signal ?? "SIGTERM");
		return true;
	}
	finish(stdout: string, code: number | null): void {
		this.stdout.end(stdout);
		// give the stream a tick to deliver, like a real process
		setImmediate(() => this.emit("close", code, null));
	}
}

function fake() {
	const child = new FakeChild();
	const calls: { bin: string; args: readonly string[]; options: unknown }[] =
		[];
	const spawn = ((bin: string, args: readonly string[], options: unknown) => {
		calls.push({ bin, args, options });
		return child;
	}) as unknown as SpawnLike;
	return { child, spawn, calls };
}

const SUMMARY = (sent: number, received: number) =>
	`PING 1.1.1.1 (1.1.1.1) 56(84) bytes of data.\n64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=9.8 ms\n\n--- 1.1.1.1 ping statistics ---\n${sent} packets transmitted, ${received} received, ${100 - received}% packet loss, time 20300ms\nrtt min/avg/max/mdev = 9.1/10.4/21.2/1.9 ms\n`;

/** What iputils ping prints for `sent` packets of which the sequence numbers in `missing` got no reply (Linux, `-n`). */
function iputils(sent: number, missing: number[]): string {
	const lines = ["PING 1.1.1.1 (1.1.1.1) 56(84) bytes of data."];
	for (let seq = 1; seq <= sent; seq += 1)
		if (!missing.includes(seq))
			lines.push(
				`64 bytes from 1.1.1.1: icmp_seq=${seq} ttl=57 time=${(9 + (seq % 7)).toFixed(1)} ms`,
			);
	const received = sent - missing.length;
	lines.push(
		"",
		"--- 1.1.1.1 ping statistics ---",
		`${sent} packets transmitted, ${received} received, ${Math.round((100 * missing.length) / sent)}% packet loss, time ${sent * 200}ms`,
		"rtt min/avg/max/mdev = 9.1/10.4/21.2/1.9 ms",
		"",
	);
	return lines.join("\n");
}

afterEach(() => {
	vi.useRealTimers();
});

describe("startBurst", () => {
	test("runs ping with a fixed argv, no shell", async () => {
		const { child, spawn, calls } = fake();
		const burst = startBurst({ spawn });
		child.finish(SUMMARY(100, 98), 0);
		await burst.done;
		expect(calls).toHaveLength(1);
		expect(calls[0]?.bin).toBe(PING_BIN);
		expect(calls[0]?.args).toEqual([
			"-n",
			"-i",
			"0.2",
			"-c",
			"100",
			"-W",
			"1",
			"1.1.1.1",
		]);
		expect([...BURST_ARGV]).toEqual(calls[0]?.args);
		const options = calls[0]?.options as { shell?: unknown } | undefined;
		expect(options?.shell).toBeFalsy();
	});

	test("parses the summary", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		child.finish(SUMMARY(100, 98), 0);
		expect(await burst.done).toEqual({
			kind: "result",
			sent: 100,
			received: 98,
		});
	});

	test("the macOS summary wording is read too", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		child.finish(
			"--- 1.1.1.1 ping statistics ---\n100 packets transmitted, 97 packets received, 3.0% packet loss\n",
			0,
		);
		expect(await burst.done).toEqual({
			kind: "result",
			sent: 100,
			received: 97,
		});
	});

	test("exit 1 with a summary (no reply at all) is a result with nothing received", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		child.finish(SUMMARY(100, 0), 1);
		expect(await burst.done).toEqual({
			kind: "result",
			sent: 100,
			received: 0,
		});
	});

	test("exit 2 is unavailable", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		child.finish("ping: socket: Operation not permitted\n", 2);
		expect(await burst.done).toEqual({
			kind: "unavailable",
			why: "This host cannot send pings",
		});
	});

	test("a spawn that throws is unavailable", async () => {
		const spawn = (() => {
			throw new Error("ENOENT");
		}) as unknown as SpawnLike;
		const burst = startBurst({ spawn });
		expect(await burst.done).toEqual({
			kind: "unavailable",
			why: "This host cannot send pings",
		});
		expect(() => burst.stop()).not.toThrow();
	});

	test("an error event (missing binary) is unavailable", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		child.emit("error", new Error("spawn /usr/bin/ping ENOENT"));
		expect(await burst.done).toEqual({
			kind: "unavailable",
			why: "This host cannot send pings",
		});
	});

	test("no summary line is unavailable with its own reason", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		child.finish("PING 1.1.1.1\n", 0);
		expect(await burst.done).toEqual({
			kind: "unavailable",
			why: "ping gave no summary",
		});
	});

	test("stop sends SIGINT; the packets of the last second are neither sent nor lost", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		burst.stop();
		expect(child.killed).toEqual(["SIGINT"]);
		// 37 sent, the last two (36, 37) have no reply yet, 3 and 20 were lost: 33 answered, 3 of them in the last second
		child.finish(iputils(37, [3, 20, 36, 37]), 0);
		expect(await burst.done).toEqual({
			kind: "result",
			sent: 32,
			received: 30,
		});
	});

	test("stopped: a lossless line shows no loss, however many packets are in flight", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		burst.stop();
		// bufferbloat: the last 3 of 60 packets are still out
		child.finish(iputils(60, [58, 59, 60]), 0);
		const outcome = await burst.done;
		expect(outcome).toEqual({ kind: "result", sent: 55, received: 55 });
	});

	test("stopped: a reply that arrived for a packet of the last second is not counted as received", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		burst.stop();
		// the last five answered and 10 was lost long ago: only that one is a loss of the 35 that count
		child.finish(iputils(40, [10]), 0);
		expect(await burst.done).toEqual({
			kind: "result",
			sent: 35,
			received: 34,
		});
	});

	test("stopped before five packets went out: nothing sent", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		burst.stop();
		child.finish(iputils(3, []), 0);
		expect(await burst.done).toEqual({
			kind: "result",
			sent: 0,
			received: 0,
		});
	});

	test("a burst that ended by itself keeps every packet", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		child.finish(iputils(100, [99, 100]), 0);
		expect(await burst.done).toEqual({
			kind: "result",
			sent: 100,
			received: 98,
		});
	});

	test("stop after the end does nothing", async () => {
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		child.finish(SUMMARY(100, 100), 0);
		await burst.done;
		burst.stop();
		expect(child.killed).toEqual([]);
	});

	test("a ping that ignores SIGINT is killed after a grace period", async () => {
		vi.useFakeTimers();
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		burst.stop();
		await vi.advanceTimersByTimeAsync(5000);
		expect(child.killed).toEqual(["SIGINT", "SIGKILL"]);
		expect(await burst.done).toEqual({
			kind: "unavailable",
			why: "ping gave no summary",
		});
	});

	test("a ping that never ends is stopped by the watchdog", async () => {
		vi.useFakeTimers();
		const { child, spawn } = fake();
		const burst = startBurst({ spawn });
		await vi.advanceTimersByTimeAsync(41_000);
		expect(child.killed[0]).toBe("SIGINT");
		child.finish(SUMMARY(100, 100), 0);
		await vi.advanceTimersByTimeAsync(1);
		expect(await burst.done).toMatchObject({ kind: "result" });
	});
});
