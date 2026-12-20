import {
	ETHERTYPE_IPV4,
	ipv4Packet,
	LINKTYPE_EN10MB,
	LINKTYPE_LINUX_SLL2,
	LINKTYPE_RAW,
	pcapFile,
	pcapHeader,
	pcapRecord,
	sll2Frame,
	udpDatagram,
} from "@neo/host";
import { describe, expect, test } from "vitest";
import { PcapReader } from "./pcap.js";
import { fixture } from "./test-support.js";

const frame = (n: number) =>
	sll2Frame(
		ipv4Packet(
			"10.0.0.1",
			"10.0.0.2",
			17,
			udpDatagram(1000 + n, 53, Buffer.from("x")),
		),
		ETHERTYPE_IPV4,
		{ ifindex: 7 + n },
	);

describe("PcapReader", () => {
	test("reads the recorded stream of tcpdump -i any: LINUX_SLL2 with an interface index", () => {
		const r = new PcapReader();
		const recs = r.push(fixture("any-dns-tls.pcap"));
		expect(r.failed).toBeNull();
		expect(recs.length).toBeGreaterThan(10);
		expect(recs[0]?.linkType).toBe(LINKTYPE_LINUX_SLL2);
		expect(recs[0]?.ifindex).toBeGreaterThan(0);
		expect(recs[0]?.ts).toBeGreaterThan(1.7e12);
		expect(recs.every((x) => x.data.length >= 20)).toBe(true);
	});

	test("a stream cut into chunks of any size gives the same records", () => {
		const whole = new PcapReader().push(fixture("any-dns-tls.pcap"));
		for (const size of [1, 7, 16, 100, 4096]) {
			const r = new PcapReader();
			const got = [];
			const data = fixture("any-dns-tls.pcap");
			for (let i = 0; i < data.length; i += size)
				got.push(...r.push(data.subarray(i, i + size)));
			expect(got.map((x) => x.data.toString("hex"))).toEqual(
				whole.map((x) => x.data.toString("hex")),
			);
			expect(r.failed).toBeNull();
		}
	});

	test("takes the time stamp in microseconds and the interface index of each record", () => {
		const recs = new PcapReader().push(
			pcapFile([
				{ ts: 1_700_000_000_123.5, data: frame(0) },
				{ ts: 1_700_000_001_000, data: frame(1) },
			]),
		);
		expect(recs.map((x) => x.ifindex)).toEqual([7, 8]);
		expect(recs[0]?.ts).toBeCloseTo(1_700_000_000_123.5, 0);
		expect(recs[1]?.ts).toBe(1_700_000_001_000);
	});

	test("reads a big-endian file and nanosecond time stamps", () => {
		const be = Buffer.concat([
			pcapHeader(LINKTYPE_EN10MB, 2048, true),
			pcapRecord({ ts: 5_000, data: Buffer.alloc(20, 1) }, true),
		]);
		const recs = new PcapReader().push(be);
		expect(recs).toHaveLength(1);
		expect(recs[0]?.linkType).toBe(LINKTYPE_EN10MB);
		expect(recs[0]?.ts).toBe(5_000);
		const ns = pcapHeader(LINKTYPE_RAW);
		ns.writeUInt32LE(0xa1b23c4d, 0);
		const rec = pcapRecord({ ts: 0, data: Buffer.alloc(20) });
		rec.writeUInt32LE(7, 0);
		rec.writeUInt32LE(500_000_000, 4);
		const got = new PcapReader().push(Buffer.concat([ns, rec]));
		expect(got[0]?.ts).toBe(7_500);
	});

	test("a zero-length record is passed on empty and does not stop the stream", () => {
		const recs = new PcapReader().push(
			Buffer.concat([
				pcapHeader(),
				pcapRecord({ ts: 1000, data: Buffer.alloc(0) }),
				pcapRecord({ ts: 2000, data: frame(0) }),
			]),
		);
		expect(recs).toHaveLength(2);
		expect(recs[0]?.data.length).toBe(0);
		expect(recs[1]?.data.length).toBeGreaterThan(0);
	});

	test("a giant record length refuses the stream and nothing is buffered for it", () => {
		const r = new PcapReader();
		const bad = pcapRecord({ ts: 1, data: Buffer.alloc(4) });
		bad.writeUInt32LE(0x7fffffff, 8);
		expect(r.push(Buffer.concat([pcapHeader(), bad]))).toEqual([]);
		expect(r.failed).toContain("record");
		expect(r.push(frame(0))).toEqual([]);
	});

	test("a stream that is not pcap, or has an unknown link type, is refused", () => {
		const a = new PcapReader();
		a.push(Buffer.alloc(40, 0x41));
		expect(a.failed).toBe("not a pcap stream");
		const b = new PcapReader();
		b.push(pcapHeader(9999));
		expect(b.failed).toContain("link type");
	});

	test("waits for a header and for the rest of a record, and keeps nothing for a refused stream", () => {
		const r = new PcapReader();
		expect(r.push(pcapHeader().subarray(0, 10))).toEqual([]);
		expect(r.failed).toBeNull();
		const rec = pcapRecord({ ts: 1, data: frame(0) });
		expect(
			r.push(Buffer.concat([pcapHeader().subarray(10), rec.subarray(0, 30)])),
		).toEqual([]);
		expect(r.push(rec.subarray(30))).toHaveLength(1);
	});
});
