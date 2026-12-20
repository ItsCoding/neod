import { describe, expect, test } from "vitest";
import { type CtEvent, parseConntrackLine } from "./conntrack.js";
import { fixture } from "./test-support.js";

const lines = (name: string) =>
	fixture(name)
		.toString("utf8")
		.split("\n")
		.filter((l) => l !== "");

const event = (l: string) => {
	const e = parseConntrackLine(l);
	expect(e, l).not.toBeNull();
	expect(e && "event" in e).toBe(true);
	return e as CtEvent;
};

describe("parseConntrackLine: recorded events", () => {
	const all = lines("ct-events.txt");

	test("a NEW line: the tuples, the mark in decimal, no counters yet, unreplied", () => {
		const e = event(
			all.find((l) => l.includes("[NEW]") && l.includes("dport=80")) ?? "",
		);
		expect(e).toMatchObject({
			event: "NEW",
			ipVer: 4,
			proto: "tcp",
			orig: {
				src: "172.17.0.2",
				dst: "172.66.157.237",
				sport: 43892,
				dport: 80,
			},
			reply: {
				src: "172.66.157.237",
				dst: "172.17.0.2",
				sport: 80,
				dport: 43892,
			},
			bytesOrig: 0,
			bytesReply: 0,
			mark: 20,
			id: 2230224733,
			replied: false,
		});
		expect(e.ts).toBeCloseTo(1795398259750.639, 0);
		expect(e.start).toBe(e.ts);
	});

	test("a DESTROY line: the counters of both directions, the end at the event and the start delta-time before it", () => {
		const e = event(
			all.find((l) => l.includes("[DESTROY]") && l.includes("dport=80")) ?? "",
		);
		expect(e).toMatchObject({
			event: "DESTROY",
			proto: "tcp",
			packetsOrig: 6,
			bytesOrig: 395,
			packetsReply: 5,
			bytesReply: 1234,
			mark: 20,
			deltaTime: 2,
			replied: true,
			id: 2230224733,
		});
		expect(e.stop).toBeCloseTo(1795398261063.401, 0);
		expect((e.stop ?? 0) - (e.start ?? 0)).toBe(2000);
	});

	test("an ICMP line: no ports, and the echo id is not the conntrack id", () => {
		const e = event(
			all.find((l) => l.includes("[DESTROY]") && l.includes(" icmp ")) ?? "",
		);
		expect(e).toMatchObject({
			proto: "icmp",
			orig: { src: "172.17.0.2", dst: "1.1.1.1", sport: 0, dport: 0 },
			bytesOrig: 84,
			id: 3637554486,
		});
	});

	test("every line of the recording but the notices parses", () => {
		const parsed = all.map((l) => parseConntrackLine(l));
		const nulls = all.filter((_, i) => parsed[i] === null);
		expect(
			nulls.every(
				(l) => l.startsWith("NOTICE:") || l.startsWith("conntrack v"),
			),
		).toBe(true);
		expect(parsed.filter((p) => p !== null)).toHaveLength(10);
	});
});

describe("parseConntrackLine: a recorded dump", () => {
	test("dump lines have no time stamp or tag, and say how long the entry has lived", () => {
		const all = lines("ct-dump.txt")
			.filter((l) => !l.startsWith("conntrack v"))
			.map(event);
		expect(all).toHaveLength(7);
		expect(
			all.every(
				(e) => e.event === "DUMP" && e.ts === undefined && e.stop === undefined,
			),
		).toBe(true);
		const tcp = all.find((e) => e.proto === "tcp" && e.orig.sport === 43892);
		expect(tcp).toMatchObject({
			bytesOrig: 395,
			bytesReply: 1234,
			deltaTime: 2,
			mark: 20,
		});
		const udp = all.find((e) => e.orig.sport === 41584);
		expect(udp).toMatchObject({
			proto: "udp",
			packetsReply: 2,
			bytesReply: 168,
		});
	});
});

describe("parseConntrackLine: other shapes", () => {
	test("IPv6 and a NAT'd flow (the reply tuple is another address)", () => {
		const v6 = event(
			"[1795398259.000001]\t    [NEW] ipv6    10 tcp      6 120 SYN_SENT src=fd00::10 dst=2606:4700::6810:84e5 sport=50000 dport=443 [UNREPLIED] src=2606:4700::6810:84e5 dst=fd00::10 sport=443 dport=50000 id=77",
		);
		expect(v6).toMatchObject({ ipVer: 6, mark: 0, orig: { src: "fd00::10" } });
		const nat = event(
			"[1795398259.000001]\t    [NEW] ipv4     2 tcp      6 120 SYN_RECV src=192.168.1.50 dst=192.168.1.2 sport=40000 dport=8080 src=172.30.1.4 dst=192.168.1.50 sport=80 dport=40000 mark=0 id=5",
		);
		expect(nat.orig.dst).toBe("192.168.1.2");
		expect(nat.reply.src).toBe("172.30.1.4");
		expect(nat.replied).toBe(true);
	});

	test("an unknown protocol is named by its number; UPDATE events are not ours", () => {
		const e = event(
			"ipv4     2 unknown  99 600 src=10.0.0.1 dst=10.0.0.2 src=10.0.0.2 dst=10.0.0.1 mark=0 use=1 id=9",
		);
		expect(e.proto).toBe("99");
		expect(
			parseConntrackLine(
				"[1795398259.000001]\t  [UPDATE] ipv4     2 tcp      6 120 ESTABLISHED src=1.1.1.1 dst=2.2.2.2 sport=1 dport=2 src=2.2.2.2 dst=1.1.1.1 sport=2 dport=1 id=1",
			),
		).toBeNull();
	});

	test("the ENOBUFS warning is recognised, the notices and the summary are not events", () => {
		expect(
			parseConntrackLine("WARNING: We have hit ENOBUFS! We are losing events."),
		).toEqual({ kind: "enobufs" });
		expect(
			parseConntrackLine(
				"NOTICE: Netlink socket buffer size has been set to 16777216 bytes.",
			),
		).toBeNull();
		expect(
			parseConntrackLine(
				"conntrack v1.4.8 (conntrack-tools): 10 flow events have been shown.",
			),
		).toBeNull();
	});

	test("garbage, partial lines and lies never throw and give null", () => {
		const bad = [
			"",
			"   ",
			"garbage",
			"ipv4 2 tcp 6",
			"ipv4     2 tcp      6 120 src=1.1.1.1 dst=2.2.2.2 sport=1 dport=2 id=1", // one tuple only
			"ipv4     2 tcp      6 120 src=not-an-ip dst=2.2.2.2 sport=1 dport=2 src=2.2.2.2 dst=1.1.1.1 sport=2 dport=1 id=1",
			"ipv4     2 tcp      6 120 src=1.1.1.1 dst=2.2.2.2 sport=99999 dport=2 src=2.2.2.2 dst=1.1.1.1 sport=2 dport=1 id=1",
			"ipv4     2 tcp      6 120 src=1.1.1.1 dst=2.2.2.2 sport=1 dport=2 src=2.2.2.2 dst=1.1.1.1 sport=2 dport=1 bytes=-5 id=1",
			"ipv4     2 tcp      6 120 src=1.1.1.1 dst=2.2.2.2 sport=1 dport=2 src=2.2.2.2 dst=1.1.1.1 sport=2 dport=1 src=3.3.3.3 id=1",
			"ipv4     2 tcp      6 120 src=1.1.1.1 dst=2.2.2.2 sport=1 dport=2 src=2.2.2.2 dst=1.1.1.1 sport=2 dport=1", // no id
			"ipv6    10 tcp      6 120 src=1.1.1.1 dst=2.2.2.2 sport=1 dport=2 src=2.2.2.2 dst=1.1.1.1 sport=2 dport=1 id=1", // family lies
			"[12345.1] [NEW] ipv4 2 tcp 6 1",
			`ipv4 2 tcp 6 120 ${"src=1.1.1.1 ".repeat(1000)}`,
			"src=1.1.1.1 dst=2.2.2.2",
			"[1795398259.000001]\t ipv4     2 tcp      6 120 src=1.1.1.1 dst=2.2.2.2 sport=1 dport=2 src=2.2.2.2 dst=1.1.1.1 sport=2 dport=1 id=1", // a time stamp without a tag
		];
		for (const l of bad) {
			expect(() => parseConntrackLine(l), l).not.toThrow();
			expect(parseConntrackLine(l), l).toBeNull();
		}
	});

	test("a missing byte counter (accounting off) is zero, not an error", () => {
		const e = event(
			"ipv4     2 udp      17 20 src=10.0.0.1 dst=10.0.0.2 sport=1 dport=53 src=10.0.0.2 dst=10.0.0.1 sport=53 dport=1 mark=0 use=1 id=3",
		);
		expect(e.bytesOrig).toBe(0);
		expect(e.deltaTime).toBeUndefined();
	});
});
