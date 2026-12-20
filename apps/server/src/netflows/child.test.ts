import { PassThrough, Readable } from "node:stream";
import {
	arpMessage,
	clientHello,
	dnsMessage,
	ETHERTYPE_ARP,
	ETHERTYPE_IPV4,
	type FlowSource,
	ipv4Packet,
	pcapHeader,
	pcapRecord,
	sll2Frame,
	tcpSegment,
	udpDatagram,
} from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { type ChildOptions, type RunningChild, startChild } from "./child.js";
import type { ChildMessage } from "./ipc.js";

const NEW = (id: number, dst = "140.82.121.4", dport = 443, sport = 50000) =>
	`[1795398259.750639]\t    [NEW] ipv4     2 tcp      6 120 SYN_SENT src=172.21.0.2 dst=${dst} sport=${sport} dport=${dport} [UNREPLIED] src=${dst} dst=172.21.0.2 sport=${dport} dport=${sport} mark=20 id=${id}`;
const DESTROY = (
	id: number,
	bytesO: number,
	bytesR: number,
	dst = "140.82.121.4",
	delta = 2,
	sport = 50000,
	dport = 443,
) =>
	`[1795398261.063401]\t[DESTROY] ipv4     2 tcp      6 118 TIME_WAIT src=172.21.0.2 dst=${dst} sport=${sport} dport=${dport} packets=6 bytes=${bytesO} src=${dst} dst=172.21.0.2 sport=${dport} dport=${sport} packets=5 bytes=${bytesR} [ASSURED] mark=20 delta-time=${delta} id=${id} [USERSPACE] portid=1`;
const DUMP = (id: number, bytesO: number, bytesR: number, delta: number) =>
	`ipv4     2 tcp      6 118 ESTABLISHED src=172.21.0.2 dst=140.82.121.4 sport=50000 dport=443 packets=6 bytes=${bytesO} src=140.82.121.4 dst=172.21.0.2 sport=443 dport=50000 packets=5 bytes=${bytesR} [ASSURED] mark=20 delta-time=${delta} use=1 id=${id}`;

const frame = (l3: Buffer, ethertype = ETHERTYPE_IPV4) =>
	sll2Frame(l3, ethertype);
const udpPacket = (
	src: string,
	dst: string,
	sport: number,
	dport: number,
	payload: Buffer,
) => frame(ipv4Packet(src, dst, 17, udpDatagram(sport, dport, payload)));

interface Harness {
	messages: ChildMessage[];
	made: { ct: PassThrough[]; pcap: PassThrough[] };
	dumps: string[][];
	/** The lines the next dump returns. */
	dumpData: string[];
	dumpCalls: number;
	child: RunningChild;
	ct: (...lines: string[]) => void;
	pcap: (...frames: Buffer[]) => void;
	clock: { t: number };
	of: <T extends ChildMessage["t"]>(t: T) => Extract<ChildMessage, { t: T }>[];
}

const running: RunningChild[] = [];
afterEach(() => {
	for (const c of running.splice(0)) c.stop();
});

function harness(
	options: Partial<ChildOptions> & {
		dumpLines?: string[];
		connectError?: "ct" | "pcap";
		/** The first n dumps fail as a missing socket does. */
		dumpFailures?: number;
	} = {},
): Harness {
	const messages: ChildMessage[] = [];
	const made = { ct: [] as PassThrough[], pcap: [] as PassThrough[] };
	const h = {
		dumpCalls: 0,
		dumps: [] as string[][],
		dumpData: [...(options.dumpLines ?? [])],
	} as Harness;
	const clock = { t: 1_795_398_259_000 };
	const source: FlowSource = {
		connect(kind) {
			const s = new PassThrough();
			if (options.connectError === kind) {
				// a socket that is still connecting
				Object.assign(s, { connecting: true });
				queueMicrotask(() =>
					s.destroy(Object.assign(new Error("nope"), { code: "ENOENT" })),
				);
				made[kind].push(s);
				return s;
			}
			made[kind].push(s);
			if (kind === "pcap") s.write(pcapHeader());
			return s;
		},
		dump() {
			h.dumpCalls++;
			if (h.dumpCalls <= (options.dumpFailures ?? 0))
				return Promise.reject(
					Object.assign(new Error("no socket"), { code: "ENOENT" }),
				);
			return Promise.resolve(
				Readable.from(
					h.dumpData.length === 0 ? [] : [`${h.dumpData.join("\n")}\n`],
				),
			);
		},
	};
	const child = startChild({
		source,
		send: (m) => {
			messages.push(m);
			return true;
		},
		now: () => clock.t,
		windowMs: 20,
		reconnect: { minMs: 5, maxMs: 20 },
		...options,
	});
	running.push(child);
	Object.assign(h, {
		messages,
		made,
		child,
		clock,
		ct: (...lines: string[]) => {
			made.ct.at(-1)?.write(`${lines.join("\n")}\n`);
		},
		pcap: (...frames: Buffer[]) => {
			for (const f of frames)
				made.pcap.at(-1)?.write(pcapRecord({ ts: clock.t, data: f }));
		},
		of: (t: string) => messages.filter((m) => m.t === t),
	});
	return h;
}

const until = async (check: () => boolean, ms = 2_000) => {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > ms) throw new Error("timed out waiting");
		await new Promise((r) => setTimeout(r, 5));
	}
};
const rowsOf = (h: Harness) => h.of("agg").flatMap((a) => a.rows);
const sumRows = (h: Harness, key: "bytesOrig" | "bytesReply" | "flows") =>
	rowsOf(h).reduce((s, r) => s + r[key], 0);

describe("conntrack events", () => {
	test("a NEW and a DESTROY make one flow with the final byte counts, attributed by tuple and mark", async () => {
		const h = harness();
		await until(() => h.made.ct.length > 0);
		h.ct(NEW(1), DESTROY(1, 395, 1234));
		await until(() => sumRows(h, "bytesReply") > 0);
		expect(rowsOf(h)).toHaveLength(1);
		expect(rowsOf(h)[0]).toMatchObject({
			proto: "tcp",
			src: "172.21.0.2",
			dst: "140.82.121.4",
			dport: 443,
			rsrc: "140.82.121.4",
			rdst: "172.21.0.2",
			mark: 20,
			bytesOrig: 395,
			bytesReply: 1234,
			flows: 1,
		});
		expect(h.of("tick")).toHaveLength(2);
		expect(h.of("tick")[0]?.item.event).toBe("NEW");
	});

	test("a burst of 5,000 short connections is all counted, none lost", async () => {
		const h = harness();
		await until(() => h.made.ct.length > 0);
		const lines: string[] = [];
		for (let i = 1; i <= 5_000; i++)
			lines.push(
				NEW(i, "1.1.1.1", 80, 10_000 + (i % 50_000)),
				DESTROY(i, 100, 200, "1.1.1.1", 0, 10_000 + (i % 50_000), 80),
			);
		h.ct(...lines);
		await until(() => sumRows(h, "flows") >= 5_000, 5_000);
		expect(sumRows(h, "flows")).toBe(5_000);
		expect(sumRows(h, "bytesReply")).toBe(5_000 * 200);
		expect(h.of("lossy")).toHaveLength(0);
	});

	test("a dump gives the counters of a long flow as deltas, and the DESTROY adds only the rest: nothing counted twice", async () => {
		const h = harness();
		await until(() => h.of("dump-done").length > 0);
		h.ct(NEW(5));
		await until(() => h.of("tick").length > 0);
		h.dumpData.push(DUMP(5, 1000, 4000, 2));
		await h.child.dump();
		await h.child.dump();
		h.ct(DESTROY(5, 1500, 6000, "140.82.121.4", 60));
		await until(() => sumRows(h, "bytesReply") >= 6000);
		expect(sumRows(h, "bytesOrig")).toBe(1500);
		expect(sumRows(h, "bytesReply")).toBe(6000);
		expect(sumRows(h, "flows")).toBe(1);
	});

	test("a flow that was already running at the first dump only sets the baseline", async () => {
		const h = harness({ dumpLines: [DUMP(9, 9_000_000, 9_000_000, 3_600)] });
		await until(() => h.of("dump-done").length > 0);
		await h.child.dump();
		expect(rowsOf(h)).toHaveLength(0);
		h.ct(DESTROY(9, 9_000_500, 9_000_700, "140.82.121.4", 3_700));
		await until(() => sumRows(h, "bytesReply") > 0);
		expect(sumRows(h, "bytesOrig")).toBe(500);
		expect(sumRows(h, "bytesReply")).toBe(700);
	});

	test("a short flow whose NEW was lost counts in full; a long one does not", async () => {
		const h = harness();
		await until(() => h.made.ct.length > 0);
		h.ct(
			DESTROY(20, 300, 700, "1.1.1.1", 1),
			DESTROY(21, 99_999, 99_999, "2.2.2.2", 4_000),
		);
		await until(() => sumRows(h, "flows") > 0);
		expect(sumRows(h, "bytesOrig")).toBe(300);
		expect(sumRows(h, "flows")).toBe(1);
	});

	test("the warning about lost events marks the window lossy, tells neod, and starts a dump", async () => {
		const h = harness();
		await until(() => h.made.ct.length > 0 && h.of("dump-done").length > 0);
		const before = h.dumpCalls;
		h.ct(
			NEW(1),
			"WARNING: We have hit ENOBUFS! We are losing events.",
			"This message means that the current netlink socket buffer size is too small.",
			"Please, check --buffer-size in conntrack(8) manpage.",
		);
		await until(() => h.of("lossy").length > 0);
		await until(() => h.of("agg").some((a) => a.lossy));
		expect(h.dumpCalls).toBeGreaterThan(before);
		// the explanation lines of the warning are not parse errors
		await until(() => h.of("counters").length > 0);
		expect(h.of("counters").at(-1)?.parseErrors).toBe(0);
	});

	test("lines faster than the limit are dropped, counted, and make the window lossy", async () => {
		const h = harness({ limits: { linesPerSecond: 50 } });
		await until(() => h.made.ct.length > 0);
		const lines: string[] = [];
		for (let i = 1; i <= 500; i++)
			lines.push(NEW(i, "1.1.1.1", 80, 10_000 + i));
		h.ct(...lines);
		await until(() => h.of("lossy").length > 0);
		await until(() => h.of("counters").some((c) => c.dropped > 300));
		expect(sumRows(h, "flows")).toBeLessThan(200);
	});

	test("a burst of dropped lines sends one lossy message per window, not one per line (M4)", async () => {
		const h = harness({ limits: { linesPerSecond: 50 }, windowMs: 60_000 });
		await until(() => h.made.ct.length > 0);
		const lines: string[] = [];
		for (let i = 1; i <= 500; i++)
			lines.push(NEW(i, "1.1.1.1", 80, 10_000 + i));
		h.ct(...lines);
		await until(() => h.of("lossy").length > 0);
		await new Promise((r) => setTimeout(r, 100));
		expect(h.of("lossy")).toHaveLength(1);
	});

	test("a dump that was cut short, or that listed nothing, ends no known flow (M3)", async () => {
		const h = harness({ dumpTimeoutMs: 30 });
		await until(() => h.of("dump-done").length > 0);
		await until(() => h.made.ct.length > 0);
		h.ct(NEW(7, "1.1.1.1", 80, 10_001));
		await until(() => h.of("tick").length > 0);
		// a dump that lists nothing (a connection that was accepted and closed at once)
		h.clock.t += 10_000;
		h.dumpData.length = 0;
		await h.child.dump();
		// the flow's end still has its baseline: it counts only its own bytes, and the flow once
		h.ct(DESTROY(7, 100, 200, "1.1.1.1", 100, 10_001, 80));
		await until(() => sumRows(h, "bytesReply") > 0);
		expect(sumRows(h, "flows")).toBe(1);
		expect(sumRows(h, "bytesReply")).toBe(200);
	});

	test("more keys than the cap in a window go to an 'other' row; the bytes are all there", async () => {
		const h = harness({ limits: { maxKeys: 5 } });
		await until(() => h.made.ct.length > 0);
		const lines: string[] = [];
		for (let i = 1; i <= 40; i++)
			lines.push(NEW(i, `9.9.9.${i}`, 443), DESTROY(i, 10, 20, `9.9.9.${i}`));
		h.ct(...lines);
		await until(() => sumRows(h, "flows") >= 40);
		expect(rowsOf(h).some((r) => r.proto === "other")).toBe(true);
		expect(sumRows(h, "bytesReply")).toBe(800);
		await until(() => h.of("counters").some((c) => c.dropped > 0));
	});

	test("text that is not conntrack output is counted as a parse error and does no harm", async () => {
		const h = harness();
		await until(() => h.made.ct.length > 0);
		h.ct(
			"garbage",
			"ipv4 2 tcp",
			"NOTICE: Netlink socket buffer size has been set to 16777216 bytes.",
		);
		await until(() => h.of("counters").some((c) => c.parseErrors >= 2));
		expect(h.of("counters").at(-1)?.parseErrors).toBe(2);
	});
});

describe("packets", () => {
	const RESOLVER = "192.168.1.1";
	test("an answer after its query gives names with who asked; an unmatched one is counted and gives none", async () => {
		const h = harness();
		await until(() => h.made.pcap.length > 0);
		const q = dnsMessage({
			id: 5,
			qr: false,
			questions: [{ name: "api.github.com", type: "A" }],
		});
		const a = dnsMessage({
			id: 5,
			qr: true,
			questions: [{ name: "api.github.com", type: "A" }],
			answers: [
				{ name: "api.github.com", type: "A", ttl: 60, data: "140.82.121.5" },
			],
		});
		const forged = dnsMessage({
			id: 6,
			qr: true,
			questions: [{ name: "update.microsoft.com", type: "A" }],
			answers: [
				{ name: "update.microsoft.com", type: "A", ttl: 60, data: "6.6.6.6" },
			],
		});
		h.pcap(
			udpPacket("172.21.0.2", RESOLVER, 40000, 53, q),
			udpPacket(RESOLVER, "172.21.0.2", 53, 40000, a),
			udpPacket(RESOLVER, "172.21.0.2", 53, 40000, forged),
		);
		await until(
			() =>
				h.of("name").length > 0 &&
				h.of("counters").some((c) => c.unmatchedDns > 0),
		);
		expect(h.of("name")).toEqual([
			{
				t: "name",
				ip: "140.82.121.5",
				name: "api.github.com",
				source: "dns",
				ttl: 60,
				queriedBy: "172.21.0.2",
			},
		]);
		expect(h.of("counters").at(-1)?.unmatchedDns).toBe(1);
	});

	test("an answer later than 5 seconds after its query gives no name", async () => {
		const h = harness();
		await until(() => h.made.pcap.length > 0);
		const q = dnsMessage({
			id: 5,
			qr: false,
			questions: [{ name: "api.github.com", type: "A" }],
		});
		const a = dnsMessage({
			id: 5,
			qr: true,
			questions: [{ name: "api.github.com", type: "A" }],
			answers: [
				{ name: "api.github.com", type: "A", ttl: 60, data: "140.82.121.5" },
			],
		});
		h.pcap(udpPacket("172.21.0.2", RESOLVER, 40000, 53, q));
		await until(() => h.of("counters").some((c) => c.packets >= 1) || true);
		await new Promise((r) => setTimeout(r, 30));
		h.clock.t += 6_000;
		h.pcap(udpPacket(RESOLVER, "172.21.0.2", 53, 40000, a));
		await until(() => h.of("counters").some((c) => c.unmatchedDns > 0));
		expect(h.of("name")).toHaveLength(0);
	});

	test("a ClientHello gives the server name for the address it went to, once", async () => {
		const h = harness();
		await until(() => h.made.pcap.length > 0);
		const hello = frame(
			ipv4Packet(
				"172.21.0.2",
				"140.82.121.5",
				6,
				tcpSegment(50000, 443, clientHello("api.github.com")),
			),
		);
		h.pcap(hello, hello, hello);
		await until(() => h.of("name").length > 0);
		await new Promise((r) => setTimeout(r, 30));
		expect(h.of("name")).toEqual([
			{
				t: "name",
				ip: "140.82.121.5",
				name: "api.github.com",
				source: "tls",
				ttl: 3600,
				queriedBy: "172.21.0.2",
			},
		]);
	});

	test("a ClientHello cut by the capture is counted, not an error", async () => {
		const h = harness();
		await until(() => h.made.pcap.length > 0);
		const cut = clientHello("api.github.com", 1200).subarray(0, 60);
		h.pcap(
			frame(
				ipv4Packet(
					"172.21.0.2",
					"140.82.121.5",
					6,
					tcpSegment(50000, 443, cut),
				),
			),
		);
		await until(() => h.of("counters").some((c) => c.tlsTruncated === 1));
		expect(h.of("counters").at(-1)?.parseErrors).toBe(0);
		expect(h.of("name")).toHaveLength(0);
	});

	test("ARP gives the MAC of an address", async () => {
		const h = harness();
		await until(() => h.made.pcap.length > 0);
		h.pcap(
			sll2Frame(
				arpMessage(
					2,
					"52:54:00:4a:1c:07",
					"192.168.1.50",
					"02:00:00:00:00:fe",
					"192.168.1.2",
				),
				ETHERTYPE_ARP,
			),
		);
		await until(() => h.of("mac").length > 0);
		expect(h.of("mac")[0]).toEqual({
			t: "mac",
			ip: "192.168.1.50",
			mac: "52:54:00:4a:1c:07",
		});
	});

	test("a malformed DNS message is a parse error, not a crash; the next packet still works", async () => {
		const h = harness();
		await until(() => h.made.pcap.length > 0);
		const loop = Buffer.concat([
			Buffer.alloc(12),
			Buffer.from([0xc0, 12, 0, 1, 0, 1]),
		]);
		loop.writeUInt16BE(1, 4);
		const hello = frame(
			ipv4Packet(
				"172.21.0.2",
				"140.82.121.5",
				6,
				tcpSegment(50000, 443, clientHello("ok.example")),
			),
		);
		h.pcap(udpPacket(RESOLVER, "172.21.0.2", 53, 40000, loop), hello);
		await until(() => h.of("name").length > 0);
		await until(() => h.of("counters").some((c) => c.parseErrors === 1));
	});

	test("packets faster than the limit are dropped and counted; the ones that fit are parsed", async () => {
		const h = harness({ limits: { packetsPerSecond: 10 } });
		await until(() => h.made.pcap.length > 0);
		const f = udpPacket(
			"172.21.0.2",
			RESOLVER,
			40000,
			53,
			dnsMessage({
				id: 1,
				qr: false,
				questions: [{ name: "a.example", type: "A" }],
			}),
		);
		h.pcap(...Array.from({ length: 200 }, () => f));
		await until(() => h.of("counters").some((c) => c.packets === 200));
		expect(h.of("counters").at(-1)?.dropped).toBeGreaterThan(150);
	});

	test("a pcap stream that breaks the format is dropped and the child connects again", async () => {
		const h = harness();
		await until(() => h.made.pcap.length > 0);
		const bad = pcapRecord({ ts: 1, data: Buffer.alloc(4) });
		bad.writeUInt32LE(0x7fffffff, 8);
		made(h).pcap.at(-1)?.write(bad);
		await until(() => h.made.pcap.length > 1);
		expect(
			h.of("source").some((s) => s.kind === "pcap" && s.state === "restarting"),
		).toBe(true);
	});
});

const made = (h: Harness) => h.made;

describe("the connections to the units", () => {
	test("a source that is not there is 'missing' and is tried again; one that ends is 'restarting', and the window is lossy", async () => {
		const h = harness({ connectError: "pcap" });
		await until(() => h.made.pcap.length >= 2);
		expect(
			h.of("source").some((s) => s.kind === "pcap" && s.state === "missing"),
		).toBe(true);
		await until(() =>
			h.of("source").some((s) => s.kind === "ct" && s.state === "connected"),
		);
		h.made.ct[0]?.end();
		await until(() => h.made.ct.length >= 2);
		expect(
			h.of("source").some((s) => s.kind === "ct" && s.state === "restarting"),
		).toBe(true);
		await until(() => h.of("lossy").length > 0);
		await until(
			() =>
				h.of("source").filter((s) => s.kind === "ct" && s.state === "connected")
					.length >= 1,
		);
	});

	test("a dump reports its entry count and the state of its source", async () => {
		const h = harness({
			dumpLines: [
				DUMP(1, 1, 1, 100),
				DUMP(2, 1, 1, 100),
				"conntrack v1.4.8 (conntrack-tools): 2 flow entries have been shown.",
			],
		});
		await until(() => h.of("dump-done").length > 0);
		expect(h.of("dump-done")[0]?.entries).toBe(3);
		expect(
			h
				.of("source")
				.some((s) => s.kind === "ctdump" && s.state === "connected"),
		).toBe(true);
	});

	test("a dump that fails (no socket) still says dump-done, so neod asks again, and the next dump runs (I1)", async () => {
		const h = harness({ dumpFailures: 1, dumpLines: [DUMP(1, 1, 1, 100)] });
		await until(() => h.of("dump-done").length > 0);
		expect(h.of("dump-done")[0]?.entries).toBe(0);
		expect(h.of("source").filter((s) => s.kind === "ctdump")[0]?.state).toBe(
			"missing",
		);
		await h.child.dump();
		expect(h.dumpCalls).toBe(2);
		expect(h.of("dump-done")).toHaveLength(2);
		expect(h.of("dump-done")[1]?.entries).toBe(1);
		expect(
			h
				.of("source")
				.filter((s) => s.kind === "ctdump")
				.at(-1)?.state,
		).toBe("connected");
	});

	test("stop closes every connection (so the units end)", async () => {
		const h = harness();
		await until(() => h.made.ct.length > 0 && h.made.pcap.length > 0);
		h.child.stop();
		await until(
			() =>
				h.made.ct[0]?.destroyed === true && h.made.pcap[0]?.destroyed === true,
		);
	});
});
