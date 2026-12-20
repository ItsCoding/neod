import { createMockFlowSource } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ParentMessage } from "./ipc.js";
import {
	type ChildHandle,
	dumpIntervalSeconds,
	inProcessChild,
	Supervisor,
} from "./supervisor.js";

class FakeChild implements ChildHandle {
	sent: ParentMessage[] = [];
	killed = false;
	private message: ((m: unknown) => void) | null = null;
	private exit: ((r: string) => void) | null = null;
	send(m: ParentMessage) {
		this.sent.push(m);
	}
	onMessage(cb: (m: unknown) => void) {
		this.message = cb;
	}
	onExit(cb: (r: string) => void) {
		this.exit = cb;
	}
	kill() {
		this.killed = true;
	}
	emit(m: unknown) {
		this.message?.(m);
	}
	die(reason = "exit 1") {
		this.exit?.(reason);
	}
}

let children: FakeChild[];
const spawn = () => {
	const c = new FakeChild();
	children.push(c);
	return c;
};
const last = () => {
	const c = children.at(-1);
	if (!c) throw new Error("no child");
	return c;
};

beforeEach(() => {
	vi.useFakeTimers();
	children = [];
});
afterEach(() => {
	vi.useRealTimers();
});

const agg = (n = 1) => ({
	t: "agg",
	window: 1000,
	lossy: false,
	rows: Array.from({ length: n }, (_, i) => ({
		proto: "tcp",
		src: "172.21.0.2",
		dst: `1.1.1.${i}`,
		dport: 443,
		rsrc: `1.1.1.${i}`,
		rdst: "172.21.0.2",
		mark: 0,
		bytesOrig: 1,
		bytesReply: 2,
		flows: 1,
		firstTs: 1,
		lastTs: 2,
	})),
});

describe("Supervisor", () => {
	test("starts one child, hands out valid aggregates, observations, ticks and lossy windows", () => {
		const s = new Supervisor({ spawn });
		const aggs: unknown[] = [];
		const obs: unknown[] = [];
		const ticks: unknown[] = [];
		const lossy: [number, number][] = [];
		s.onAggregate((m) => aggs.push(m));
		s.onObservation((m) => obs.push(m));
		s.onTick((m) => ticks.push(m));
		s.onLossy((a, b) => lossy.push([a, b]));
		s.start();
		s.start();
		expect(children).toHaveLength(1);
		const c = last();
		c.emit(agg(2));
		c.emit({
			t: "name",
			ip: "1.2.3.4",
			name: "a.example",
			source: "dns",
			ttl: 60,
			queriedBy: "10.0.0.2",
		});
		c.emit({ t: "mac", ip: "10.0.0.2", mac: "52:54:00:4a:1c:07" });
		c.emit({ t: "lossy", from: 1, to: 2 });
		c.emit({
			t: "tick",
			item: {
				ts: 1,
				event: "NEW",
				proto: "tcp",
				src: "a",
				dst: "b",
				sport: 1,
				dport: 2,
				rsrc: "b",
				rdst: "a",
				mark: 0,
				bytesOrig: 0,
				bytesReply: 0,
			},
		});
		expect(aggs).toHaveLength(1);
		expect(obs).toHaveLength(2);
		expect(ticks).toHaveLength(1);
		expect(lossy).toEqual([[1, 2]]);
		expect(s.counters().invalid).toBe(0);
	});

	test("invalid messages are dropped and counted: unknown type, wrong field, too many rows, a name that is too long", () => {
		const s = new Supervisor({ spawn });
		const got: unknown[] = [];
		s.onAggregate((m) => got.push(m));
		s.onObservation((m) => got.push(m));
		s.start();
		const c = last();
		c.emit({ t: "evil" });
		c.emit("a string");
		c.emit(null);
		c.emit({ ...agg(1), lossy: "yes" });
		c.emit(agg(501));
		c.emit({
			t: "name",
			ip: "1.2.3.4",
			name: "a".repeat(300),
			source: "dns",
			ttl: 60,
			queriedBy: null,
		});
		c.emit({
			t: "name",
			ip: "1.2.3.4",
			name: "a.example",
			source: "magic",
			ttl: 60,
			queriedBy: null,
		});
		c.emit({ t: "mac", ip: "1.2.3.4", mac: "not a mac" });
		expect(got).toEqual([]);
		expect(s.counters().invalid).toBe(8);
		c.emit(agg(1));
		expect(got).toHaveLength(1);
	});

	test("counters and the state of each source come from the child", () => {
		const s = new Supervisor({ spawn });
		s.start();
		expect(s.sourceStates()).toEqual({
			ct: "restarting",
			ctdump: "restarting",
			pcap: "restarting",
		});
		const c = last();
		c.emit({ t: "source", kind: "ct", state: "connected" });
		c.emit({ t: "source", kind: "pcap", state: "missing" });
		expect(s.sourceStates()).toEqual({
			ct: "connected",
			ctdump: "restarting",
			pcap: "missing",
		});
		c.emit({
			t: "counters",
			parseErrors: 3,
			dropped: 4,
			unmatchedDns: 5,
			tlsTruncated: 6,
			ctLines: 7,
			packets: 8,
		});
		expect(s.counters()).toMatchObject({
			parseErrors: 3,
			dropped: 4,
			unmatchedDns: 5,
			packets: 8,
		});
	});

	test("a child that dies is started again after 1 s, then 2 s, 4 s ... up to 60 s, and the tab says 'restarting'", () => {
		const s = new Supervisor({ spawn });
		s.start();
		last().emit({ t: "source", kind: "ct", state: "connected" });
		const delays: number[] = [];
		for (let i = 0; i < 9; i++) {
			const before = children.length;
			last().die();
			expect(s.sourceStates().ct).toBe("restarting");
			// find the delay: the child must not be there one millisecond early
			let waited = 0;
			while (children.length === before) {
				vi.advanceTimersByTime(1);
				waited++;
				if (waited > 70_000) throw new Error("never restarted");
			}
			delays.push(waited);
		}
		expect(delays).toEqual([
			1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000,
		]);
		expect(s.counters().restarts).toBe(9);
	});

	test("a child that ran for a minute starts the backoff over", () => {
		const s = new Supervisor({ spawn });
		s.start();
		last().die();
		vi.advanceTimersByTime(1000);
		last().die();
		vi.advanceTimersByTime(2000);
		expect(children).toHaveLength(3);
		vi.advanceTimersByTime(61_000);
		last().die();
		vi.advanceTimersByTime(999);
		expect(children).toHaveLength(3);
		vi.advanceTimersByTime(1);
		expect(children).toHaveLength(4);
	});

	test("a spawn that throws is tried again with the backoff", () => {
		let fail = 2;
		const s = new Supervisor({
			spawn: () => {
				if (fail-- > 0) throw new Error("no fork");
				return spawn();
			},
		});
		s.start();
		expect(children).toHaveLength(0);
		vi.advanceTimersByTime(1000);
		vi.advanceTimersByTime(2000);
		expect(children).toHaveLength(1);
	});

	test("messages of a child that is already replaced are ignored", () => {
		const s = new Supervisor({ spawn });
		const got: unknown[] = [];
		s.onAggregate((m) => got.push(m));
		s.start();
		const old = last();
		old.die();
		vi.advanceTimersByTime(1000);
		old.emit(agg(1));
		expect(got).toEqual([]);
		last().emit(agg(1));
		expect(got).toHaveLength(1);
	});

	test("stop tells the child to stop, kills it, and nothing is restarted", () => {
		const s = new Supervisor({ spawn });
		s.start();
		const c = last();
		s.stop();
		expect(c.sent).toEqual([{ t: "stop" }]);
		expect(c.killed).toBe(true);
		expect(s.sourceStates()).toEqual({ ct: "off", ctdump: "off", pcap: "off" });
		c.die();
		vi.advanceTimersByTime(120_000);
		expect(children).toHaveLength(1);
		expect(s.isRunning).toBe(false);
	});

	test("a dump is requested 30 to 60 seconds after the last one, longer for a big table", () => {
		expect(dumpIntervalSeconds(0)).toBe(30);
		expect(dumpIntervalSeconds(50_000)).toBe(40);
		expect(dumpIntervalSeconds(10_000_000)).toBe(60);
		const s = new Supervisor({ spawn });
		s.start();
		const c = last();
		c.emit({ t: "dump-done", entries: 0 });
		vi.advanceTimersByTime(29_999);
		expect(c.sent.filter((m) => m.t === "dump")).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(c.sent.filter((m) => m.t === "dump")).toHaveLength(1);
		c.emit({ t: "dump-done", entries: 50_000 });
		vi.advanceTimersByTime(39_999);
		expect(c.sent.filter((m) => m.t === "dump")).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(c.sent.filter((m) => m.t === "dump")).toHaveLength(2);
	});

	test("a dump that never says dump-done does not end the schedule: the next one is asked for after the interval and a timeout, again and again (I1)", () => {
		const s = new Supervisor({ spawn });
		s.start();
		const c = last();
		const dumps = () => c.sent.filter((m) => m.t === "dump").length;
		// nothing came back from the first dump (the child had none to say)
		vi.advanceTimersByTime(94_999);
		expect(dumps()).toBe(0);
		vi.advanceTimersByTime(1);
		expect(dumps()).toBe(1);
		vi.advanceTimersByTime(95_000);
		expect(dumps()).toBe(2);
		// a dump-done puts the normal rhythm back
		c.emit({ t: "dump-done", entries: 0 });
		vi.advanceTimersByTime(30_000);
		expect(dumps()).toBe(3);
	});

	test("requestDump asks the child now", () => {
		const s = new Supervisor({ spawn });
		s.start();
		s.requestDump();
		expect(last().sent).toEqual([{ t: "dump" }]);
	});
});

describe("inProcessChild with the scripted source of the mock host", () => {
	test("gives the same messages as a process would: names, aggregates, a connected source", async () => {
		vi.useRealTimers();
		const source = createMockFlowSource({ tickMs: 20 });
		const s = new Supervisor({
			spawn: inProcessChild(source, { windowMs: 50 }),
		});
		const names: string[] = [];
		const aggs: unknown[] = [];
		s.onObservation((m) => {
			if (m.t === "name") names.push(m.name);
		});
		s.onAggregate((m) => aggs.push(m));
		s.start();
		const start = Date.now();
		while ((names.length < 2 || aggs.length < 1) && Date.now() - start < 8_000)
			await new Promise((r) => setTimeout(r, 20));
		s.stop();
		expect(new Set(names)).toEqual(
			new Set(["api.github.com", "cdn.example.net"]),
		);
		expect(aggs.length).toBeGreaterThan(0);
		expect(s.counters().invalid).toBe(0);
	});
});
