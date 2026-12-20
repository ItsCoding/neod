import { createMockLan, MOCK_LAN } from "@neo/host";
import { describe, expect, test } from "vitest";
import { magicPacket } from "./mac.js";
import {
	cleanName,
	lookupName,
	mdnsQuery,
	netbiosQuery,
	parseMdnsPtr,
	parseNetbiosName,
} from "./names.js";

function name(...labels: string[]): number[] {
	return [...labels.flatMap((l) => [l.length, ...Buffer.from(l)]), 0];
}

/** A DNS response with one PTR answer; `compress` points the owner name at the question (offset 12). */
function ptrAnswer(
	target: string[],
	over: { compress?: boolean; flags?: number } = {},
): Uint8Array {
	const q = name("20", "0", "40", "10", "in-addr", "arpa");
	const rdata = name(...target);
	const flags = over.flags ?? 0x8400;
	return Uint8Array.from([
		0x6e,
		0x65,
		flags >> 8,
		flags & 255,
		0,
		1,
		0,
		1,
		0,
		0,
		0,
		0,
		...q,
		0,
		12,
		0,
		1,
		...(over.compress ? [0xc0, 12] : q),
		0,
		12,
		0x80,
		1,
		0,
		0,
		0,
		120,
		0,
		rdata.length,
		...rdata,
	]);
}

describe("cleanName", () => {
	test("trims, drops control characters, a trailing dot and .local", () => {
		expect(cleanName("  macbook.local.  ")).toBe("macbook");
		expect(cleanName("host.local")).toBe("host");
		expect(cleanName("pc\u0000\u0007\n-1")).toBe("pc-1");
		expect(cleanName("nas.example.org.")).toBe("nas.example.org");
	});
	test("bidi overrides and zero-width characters go", () => {
		expect(cleanName("a‮b​c")).toBe("abc");
	});
	test("at most 63 characters", () => {
		expect(cleanName("x".repeat(200))).toHaveLength(63);
		expect(Array.from(cleanName("é".repeat(100)) ?? "")).toHaveLength(63);
	});
	test("nothing left is null", () => {
		expect(cleanName("")).toBeNull();
		expect(cleanName("  \u0000 ")).toBeNull();
		expect(cleanName(".local")).toBeNull();
		expect(cleanName(".")).toBeNull();
	});
});

describe("mDNS", () => {
	test("the query asks for the PTR of the reverse name", () => {
		const q = Buffer.from(mdnsQuery("192.168.1.20"));
		expect(q.readUInt16BE(4)).toBe(1);
		expect(q.toString("latin1", 12)).toContain("in-addr");
		expect(q.toString("latin1", 13, 15)).toBe("20");
		expect(q.readUInt16BE(q.length - 4)).toBe(12);
		expect(() => mdnsQuery("not an ip")).toThrow();
	});

	test("a PTR answer gives the host name without .local", () => {
		expect(parseMdnsPtr(ptrAnswer(["macbook", "local"]))).toBe("macbook");
		expect(
			parseMdnsPtr(
				ptrAnswer(["Sam's MacBook Pro", "local"], { compress: true }),
			),
		).toBe("Sam's MacBook Pro");
	});

	test("a name of control characters, a query, an error and truncated bytes give null", () => {
		expect(parseMdnsPtr(ptrAnswer(["\u0007", "local"]))).toBeNull();
		expect(parseMdnsPtr(ptrAnswer(["x"], { flags: 0x0000 }))).toBeNull();
		expect(parseMdnsPtr(ptrAnswer(["x"], { flags: 0x8403 }))).toBeNull();
		const good = ptrAnswer(["macbook", "local"]);
		for (const n of [0, 5, 12, 30, good.length - 1])
			expect(parseMdnsPtr(good.slice(0, n))).toBeNull();
	});

	test("a pointer loop and garbage give null and do not hang", () => {
		const loop = Uint8Array.from([
			0, 1, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0xc0, 12, 0, 12, 0, 1, 0, 0, 0, 1,
			0, 2, 0xc0, 12,
		]);
		expect(parseMdnsPtr(loop)).toBeNull();
		expect(parseMdnsPtr(new Uint8Array(200).fill(0xff))).toBeNull();
	});
});

/** A node status response listing `names` as [name, suffix, group]. */
function nbstat(
	names: [string, number, boolean][],
	pointer = false,
): Uint8Array {
	const entries = names.flatMap(([n, suffix, group]) => [
		...Buffer.from(n.padEnd(15, " "), "latin1"),
		suffix,
		group ? 0x84 : 0x04,
		0,
	]);
	const rdata = [names.length, ...entries, ...new Array<number>(46).fill(0)];
	return Uint8Array.from([
		0x6e,
		0x65,
		0x84,
		0,
		0,
		0,
		0,
		1,
		0,
		0,
		0,
		0,
		...(pointer
			? [0xc0, 12]
			: [0x20, ...Buffer.from(`CK${"A".repeat(30)}`), 0]),
		0,
		0x21,
		0,
		1,
		0,
		0,
		0,
		0,
		rdata.length >> 8,
		rdata.length & 255,
		...rdata,
	]);
}

describe("NetBIOS", () => {
	test("the query is a node status request for *", () => {
		const q = Buffer.from(netbiosQuery());
		expect(q).toHaveLength(50);
		expect(q.readUInt16BE(4)).toBe(1);
		expect(q.readUInt16BE(46)).toBe(0x21);
	});

	test("the first unique name with suffix 0x00", () => {
		const answer = nbstat([
			["WORKGROUP", 0x00, true],
			["GAMING-PC", 0x20, false],
			["GAMING-PC", 0x00, false],
			["OTHER", 0x00, false],
		]);
		expect(parseNetbiosName(answer)).toBe("GAMING-PC");
		expect(parseNetbiosName(nbstat([["PC", 0x00, false]], true))).toBe("PC");
	});

	test("only group names, a query, and truncated bytes give null", () => {
		expect(parseNetbiosName(nbstat([["WORKGROUP", 0x00, true]]))).toBeNull();
		expect(parseNetbiosName(netbiosQuery())).toBeNull();
		const good = nbstat([["PC", 0x00, false]]);
		for (const n of [0, 11, 20, 50, 60, good.length - 50])
			expect(parseNetbiosName(good.slice(0, n))).toBeNull();
		expect(parseNetbiosName(new Uint8Array(100).fill(0xff))).toBeNull();
	});
});

describe("lookupName", () => {
	const none = async () => null;
	const query =
		(answers: Record<number, Uint8Array | null>) =>
		async (o: { port: number }) =>
			answers[o.port] ?? null;

	test("DNS wins, then mDNS, then NetBIOS", async () => {
		const mdns = ptrAnswer(["macbook", "local"]);
		const nb = nbstat([["PC", 0, false]]);
		const both = query({ 5353: mdns, 137: nb });
		expect(
			await lookupName("192.168.1.20", {
				reverse: async () => ["Host.lan."],
				query: both,
			}),
		).toEqual({ name: "Host.lan", source: "dns" });
		expect(
			await lookupName("192.168.1.20", {
				reverse: async () => [],
				query: both,
			}),
		).toEqual({ name: "macbook", source: "mdns" });
		expect(
			await lookupName("192.168.1.20", {
				reverse: async () => {
					throw new Error("NXDOMAIN");
				},
				query: query({ 137: nb }),
			}),
		).toEqual({ name: "PC", source: "netbios" });
		expect(
			await lookupName("192.168.1.20", {
				reverse: async () => [],
				query: none,
			}),
		).toBeNull();
	});

	test("a DNS answer of control characters falls through; a non-IPv4 address is not asked", async () => {
		const nb = nbstat([["PC", 0, false]]);
		expect(
			await lookupName("192.168.1.20", {
				reverse: async () => ["\u0007"],
				query: query({ 137: nb }),
			}),
		).toMatchObject({ source: "netbios" });
		expect(
			await lookupName("fe80::1", { reverse: async () => ["x"], query: none }),
		).toBeNull();
	});

	test("a step that takes too long is skipped", async () => {
		const slow = () => new Promise<string[]>(() => {});
		const t0 = Date.now();
		const result = await lookupName("192.168.1.20", {
			reverse: slow,
			query: query({ 5353: ptrAnswer(["mac", "local"]) }),
			timeoutMs: 30,
		});
		expect(result).toEqual({ name: "mac", source: "mdns" });
		expect(Date.now() - t0).toBeLessThan(500);
	});

	test("the scripted LAN of the mock host answers in the formats the readers expect", async () => {
		let now = 0;
		const lan = createMockLan({ clock: () => now });
		const reverse = async () => [] as string[];
		expect(
			await lookupName("192.168.1.20", { reverse, query: lan.query }),
		).toEqual({ name: "macbook", source: "mdns" });
		expect(
			await lookupName("192.168.1.248", { reverse, query: lan.query }),
		).toEqual({ name: "NAS", source: "netbios" });
		expect(
			await lookupName("192.168.1.60", { reverse, query: lan.query }),
		).toBeNull();
		// the sleeping PC does not answer until it is woken
		expect(
			await lookupName(MOCK_LAN.pcIp, { reverse, query: lan.query }),
		).toBeNull();
		await lan.sendUdp({
			from: MOCK_LAN.address,
			to: MOCK_LAN.broadcast,
			port: 9,
			payload: magicPacket(MOCK_LAN.pcMac),
			broadcast: true,
		});
		now += 3000;
		expect(
			await lookupName(MOCK_LAN.pcIp, { reverse, query: lan.query }),
		).toEqual({ name: "GAMING-PC", source: "netbios" });
	});
});
