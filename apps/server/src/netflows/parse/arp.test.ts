import {
	arpMessage,
	ETHERTYPE_ARP,
	ETHERTYPE_IPV6,
	ipv6Packet,
	ndMessage,
} from "@neo/host";
import { describe, expect, test } from "vitest";
import { parseArp, parseNd } from "./arp.js";
import { fixtureRecords, sllRecord } from "./test-support.js";

describe("parseArp", () => {
	test("the recorded requests and replies give the sender's address and MAC", () => {
		const got = fixtureRecords("any-arp.pcap").map(parseArp);
		expect(got.every((g) => g !== null)).toBe(true);
		expect(got[0]).toEqual({ ip: "172.17.0.2", mac: "8e:0c:59:75:6c:ea" });
		expect(got[2]).toEqual({ ip: "172.17.0.1", mac: "ce:16:f3:3a:00:a1" });
	});

	test("a probe (sender 0.0.0.0) and an all-zero MAC say nothing", () => {
		const rec = (m: Buffer) => sllRecord(m, ETHERTYPE_ARP);
		expect(
			parseArp(
				rec(
					arpMessage(
						1,
						"02:00:00:00:00:09",
						"0.0.0.0",
						"00:00:00:00:00:00",
						"10.0.0.5",
					),
				),
			),
		).toBeNull();
		expect(
			parseArp(
				rec(
					arpMessage(
						2,
						"00:00:00:00:00:00",
						"10.0.0.5",
						"02:00:00:00:00:09",
						"10.0.0.6",
					),
				),
			),
		).toBeNull();
	});

	test("an unknown operation, another hardware type, and a short message are refused", () => {
		const good = arpMessage(
			1,
			"02:00:00:00:00:09",
			"10.0.0.5",
			"00:00:00:00:00:00",
			"10.0.0.6",
		);
		const rec = (m: Buffer) => sllRecord(m, ETHERTYPE_ARP);
		expect(parseArp(rec(good))).toEqual({
			ip: "10.0.0.5",
			mac: "02:00:00:00:00:09",
		});
		const op = Buffer.from(good);
		op.writeUInt16BE(9, 6);
		expect(parseArp(rec(op))).toBeNull();
		const hw = Buffer.from(good);
		hw.writeUInt16BE(6, 0);
		expect(parseArp(rec(hw))).toBeNull();
		expect(parseArp(rec(good.subarray(0, 20)))).toBeNull();
		expect(parseArp(sllRecord(good, 0x0800))).toBeNull();
	});
});

describe("parseNd", () => {
	const nd = (type: 135 | 136, src: string, target: string, mac?: string) =>
		sllRecord(
			ipv6Packet(src, "ff02::1", 58, ndMessage(type, target, mac)),
			ETHERTYPE_IPV6,
		);

	test("a solicitation gives the sender's address and the MAC of its option", () => {
		expect(
			parseNd(nd(135, "fd00::10", "fd00::1", "02:00:00:00:00:10")),
		).toEqual({
			ip: "fd00::10",
			mac: "02:00:00:00:00:10",
		});
	});

	test("an advertisement gives the target address and the MAC of its option", () => {
		expect(
			parseNd(nd(136, "fe80::2", "fd00::20", "02:00:00:00:00:20")),
		).toEqual({
			ip: "fd00::20",
			mac: "02:00:00:00:00:20",
		});
	});

	test("no option, a duplicate address check (source ::), another type and a cut message give null", () => {
		expect(parseNd(nd(135, "fd00::10", "fd00::1"))).toBeNull();
		expect(parseNd(nd(135, "::", "fd00::1", "02:00:00:00:00:10"))).toBeNull();
		const echo = Buffer.from(ndMessage(135, "fd00::1", "02:00:00:00:00:10"));
		echo[0] = 128;
		expect(
			parseNd(
				sllRecord(ipv6Packet("fd00::10", "fd00::1", 58, echo), ETHERTYPE_IPV6),
			),
		).toBeNull();
		const cut = ipv6Packet(
			"fd00::10",
			"ff02::1",
			58,
			ndMessage(135, "fd00::1", "02:00:00:00:00:10"),
		);
		expect(parseNd(sllRecord(cut.subarray(0, 60), ETHERTYPE_IPV6))).toBeNull();
	});

	test("an option with length 0 does not loop", () => {
		const m = Buffer.from(ndMessage(135, "fd00::1", "02:00:00:00:00:10"));
		m[25] = 0;
		expect(
			parseNd(
				sllRecord(ipv6Packet("fd00::10", "ff02::1", 58, m), ETHERTYPE_IPV6),
			),
		).toBeNull();
	});
});
