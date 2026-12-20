import {
	ETHERTYPE_IPV4,
	ETHERTYPE_IPV6,
	ethernetFrame,
	ipv4Packet,
	ipv6Packet,
	LINKTYPE_EN10MB,
	LINKTYPE_RAW,
	tcpSegment,
	udpDatagram,
} from "@neo/host";
import { describe, expect, test } from "vitest";
import { formatIPv6, parsePacket } from "./packet.js";
import { fixtureRecords, rawRecord, sllRecord } from "./test-support.js";

const udp = (n: number) => udpDatagram(40000, 53, Buffer.from(`q${n}`));

describe("parsePacket", () => {
	test("every record of the recorded capture is an IPv4 UDP or TCP packet with its payload", () => {
		const packets = fixtureRecords("any-dns-tls.pcap").map(parsePacket);
		expect(packets.every((p) => p !== null)).toBe(true);
		const first = packets[0];
		expect(first).toMatchObject({
			ipVer: 4,
			src: "172.17.0.2",
			dst: "192.168.65.7",
			proto: 17,
			dport: 53,
		});
		expect(first?.payload.length).toBe(29);
		const tcp = packets.filter((p) => p?.proto === 6);
		expect(tcp).toHaveLength(2);
		expect(tcp.map((p) => p?.dport)).toEqual([443, 443]);
		expect(tcp[0]?.payload.length).toBe(1571);
	});

	test("IPv4 over SLL2: addresses, ports, the payload, and the MAC of a packet that arrived", () => {
		const p = parsePacket(
			sllRecord(
				ipv4Packet(
					"10.0.0.1",
					"10.0.0.2",
					6,
					tcpSegment(5000, 443, Buffer.from("hello")),
				),
				ETHERTYPE_IPV4,
				{
					mac: "aa:bb:cc:00:11:22",
				},
			),
		);
		expect(p).toMatchObject({
			src: "10.0.0.1",
			dst: "10.0.0.2",
			sport: 5000,
			dport: 443,
			mac: "aa:bb:cc:00:11:22",
		});
		expect(p?.payload.toString()).toBe("hello");
	});

	test("the MAC of a packet the host sent (packet type 4) is not a peer's and is left out", () => {
		const p = parsePacket(
			sllRecord(
				ipv4Packet("10.0.0.1", "10.0.0.2", 17, udp(1)),
				ETHERTYPE_IPV4,
				{ packetType: 4 },
			),
		);
		expect(p?.mac).toBeUndefined();
	});

	test("IPv6 over SLL2, Ethernet and a raw IP capture", () => {
		const v6 = ipv6Packet("fd00::10", "2001:db8::1", 17, udp(1));
		expect(parsePacket(sllRecord(v6, ETHERTYPE_IPV6))).toMatchObject({
			ipVer: 6,
			src: "fd00::10",
			dst: "2001:db8::1",
			dport: 53,
		});
		const eth = ethernetFrame(
			ipv4Packet("1.1.1.1", "2.2.2.2", 17, udp(1)),
			ETHERTYPE_IPV4,
			"02:00:00:aa:00:01",
		);
		expect(parsePacket(rawRecord(eth, LINKTYPE_EN10MB))).toMatchObject({
			src: "1.1.1.1",
			mac: "02:00:00:aa:00:01",
		});
		expect(parsePacket(rawRecord(v6, LINKTYPE_RAW))?.src).toBe("fd00::10");
		expect(
			parsePacket(
				rawRecord(ipv4Packet("3.3.3.3", "4.4.4.4", 17, udp(1)), LINKTYPE_RAW),
			)?.dst,
		).toBe("4.4.4.4");
	});

	test("a VLAN tag is skipped", () => {
		const inner = ipv4Packet("1.1.1.1", "2.2.2.2", 17, udp(1));
		const tagged = Buffer.concat([
			ethernetFrame(Buffer.alloc(0), 0x8100).subarray(0, 14),
			Buffer.from([0x00, 0x05]),
			Buffer.from([ETHERTYPE_IPV4 >> 8, ETHERTYPE_IPV4 & 0xff]),
			inner,
		]);
		expect(parsePacket(rawRecord(tagged, LINKTYPE_EN10MB))?.dst).toBe(
			"2.2.2.2",
		);
	});

	test("a packet with an IPv6 extension header is not parsed", () => {
		// next header 0 = hop-by-hop options
		const withExt = ipv6Packet(
			"fd00::10",
			"2001:db8::1",
			0,
			Buffer.concat([Buffer.from([17, 0, 0, 0, 0, 0, 0, 0]), udp(1)]),
		);
		expect(parsePacket(sllRecord(withExt, ETHERTYPE_IPV6))).toBeNull();
	});

	test("an IPv4 fragment that is not the first has no transport header and is not parsed", () => {
		const pkt = ipv4Packet("1.1.1.1", "2.2.2.2", 17, udp(1));
		pkt.writeUInt16BE(0x0001, 6);
		expect(parsePacket(sllRecord(pkt, ETHERTYPE_IPV4))).toBeNull();
	});

	test("malformed packets give null and never throw: too short, a bad header length, a UDP length under 8, a TCP offset past the end", () => {
		const good = ipv4Packet("1.1.1.1", "2.2.2.2", 17, udp(1));
		const cases: Buffer[] = [
			Buffer.alloc(0),
			good.subarray(0, 10),
			good.subarray(0, 24), // UDP header cut
			Buffer.concat([Buffer.from([0x41]), good.subarray(1)]), // ihl 4 (16 bytes)
			Buffer.concat([Buffer.from([0x4f]), good.subarray(1)]), // ihl 60 > length
			(() => {
				const b = Buffer.from(good);
				b.writeUInt16BE(3, 24); // udp length 3
				return b;
			})(),
			(() => {
				const b = Buffer.from(
					ipv4Packet(
						"1.1.1.1",
						"2.2.2.2",
						6,
						tcpSegment(1, 2, Buffer.alloc(0)),
					),
				);
				b[32] = 0xf0; // data offset 60
				return b;
			})(),
			Buffer.alloc(40, 0x60), // version nibble 6, next header 0x60
			Buffer.from([0x45]),
		];
		for (const c of cases) {
			expect(() => parsePacket(sllRecord(c, ETHERTYPE_IPV4))).not.toThrow();
			expect(parsePacket(sllRecord(c, ETHERTYPE_IPV4))).toBeNull();
		}
		expect(parsePacket(rawRecord(Buffer.alloc(0), LINKTYPE_RAW))).toBeNull();
		expect(parsePacket(rawRecord(Buffer.alloc(5), 9999))).toBeNull();
		expect(
			parsePacket(rawRecord(Buffer.alloc(10), LINKTYPE_EN10MB)),
		).toBeNull();
	});

	test("an IP length longer than the capture uses what was captured", () => {
		const pkt = ipv4Packet(
			"1.1.1.1",
			"2.2.2.2",
			6,
			tcpSegment(1, 443, Buffer.alloc(100, 1)),
		);
		pkt.writeUInt16BE(1500, 2);
		const p = parsePacket(sllRecord(pkt, ETHERTYPE_IPV4));
		expect(p?.payload.length).toBe(100);
	});
});

describe("formatIPv6", () => {
	test("is RFC 5952: lower case, the longest zero run is ::", () => {
		const b = (hex: string) => Buffer.from(hex.replace(/:/g, ""), "hex");
		expect(formatIPv6(b("20010db8000000000000000100000000"), 0)).toBe(
			"2001:db8::1:0:0",
		);
		expect(formatIPv6(Buffer.alloc(16), 0)).toBe("::");
		expect(
			formatIPv6(Buffer.from("00000000000000000000000000000001", "hex"), 0),
		).toBe("::1");
		expect(
			formatIPv6(Buffer.from("fe800000000000000000000000000001", "hex"), 0),
		).toBe("fe80::1");
		expect(
			formatIPv6(Buffer.from("20010db8000100020003000400050006", "hex"), 0),
		).toBe("2001:db8:1:2:3:4:5:6");
		expect(
			formatIPv6(Buffer.from("20010db8000000000000000100000001", "hex"), 0),
		).toBe("2001:db8::1:0:1");
	});
});
