import { describe, expect, test } from "vitest";
import {
	DismissNewInput,
	FLOW_MARK_MASK,
	FLOW_MARKS,
	FLOW_PCAP_FILTER,
	FLOW_UNIT_COMMANDS,
	FlowAlertInput,
	FlowQueryInput,
	FlowQueryResult,
	NetflowsStatus,
	OwnerKey,
} from "./netflows.js";

describe("the connmark ids", () => {
	test("are unique and fit the mask, and stay clear of Tailscale's 0xff0000", () => {
		const ids = Object.values(FLOW_MARKS);
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) {
			expect(id).toBeGreaterThan(0);
			expect(id & ~FLOW_MARK_MASK).toBe(0);
			expect(id & 0xff0000).toBe(0);
		}
		expect(FLOW_MARK_MASK & 0xff0000).toBe(0);
	});
});

describe("FlowQueryInput", () => {
	test("an empty object gets the defaults", () => {
		const q = FlowQueryInput.parse({});
		expect(q.range).toBe("1h");
		expect(q.direction).toBe("both");
		expect(q.owners).toEqual([]);
		expect(q.sort).toEqual({ by: "bytesIn", dir: "desc" });
	});
	test("an unknown sort key, an oversized search, extra keys and too many owners are refused", () => {
		expect(
			FlowQueryInput.safeParse({ sort: { by: "password", dir: "asc" } })
				.success,
		).toBe(false);
		expect(FlowQueryInput.safeParse({ search: "x".repeat(201) }).success).toBe(
			false,
		);
		expect(FlowQueryInput.safeParse({ extra: 1 }).success).toBe(false);
		expect(
			FlowQueryInput.safeParse({
				owners: Array.from({ length: 51 }, (_, i) => `container:c${i}`),
			}).success,
		).toBe(false);
		expect(FlowQueryInput.safeParse({ page: 1001 }).success).toBe(false);
		expect(FlowQueryInput.safeParse({ pageSize: 201 }).success).toBe(false);
		expect(FlowQueryInput.safeParse({ range: "1y" }).success).toBe(false);
	});
	test("a good query is accepted", () => {
		const r = FlowQueryInput.safeParse({
			range: "7d",
			owners: ["stack:immich", "unit:caddy", "host:other"],
			direction: "out",
			scopes: ["internet", "lan"],
			search: "github",
			sort: { by: "bytesOut", dir: "asc" },
			page: 2,
			pageSize: 100,
		});
		expect(r.success).toBe(true);
	});
});

describe("OwnerKey", () => {
	test("takes the five kinds and refuses anything else", () => {
		for (const k of [
			"stack:x",
			"container:abc",
			"vm:0b8c4a1e-0000-4000-8000-000000000001",
			"unit:caddy",
			"host:other",
		])
			expect(OwnerKey.safeParse(k).success, k).toBe(true);
		for (const k of ["", "x", "other:x", "unit:", "unit:a\nb"])
			expect(OwnerKey.safeParse(k).success, k).toBe(false);
	});
});

describe("alert and dismiss inputs", () => {
	test("are strict", () => {
		expect(
			FlowAlertInput.safeParse({ owner: "stack:a", on: true }).success,
		).toBe(true);
		expect(
			FlowAlertInput.safeParse({ owner: "stack:a", on: true, x: 1 }).success,
		).toBe(false);
		expect(
			DismissNewInput.safeParse({ owner: "stack:a", key: "" }).success,
		).toBe(false);
	});
});

describe("the fixed unit commands", () => {
	test("the filter is one line without quotes, and the pcap command quotes it once", () => {
		expect(FLOW_PCAP_FILTER).not.toMatch(/['"\n$`\\%]/);
		expect(FLOW_UNIT_COMMANDS.pcap).toBe(
			`/usr/bin/tcpdump -i any -nn -U -w - -s 2048 '${FLOW_PCAP_FILTER}'`,
		);
	});
});

describe("result and status shapes", () => {
	test("an empty result and a fresh status parse", () => {
		expect(
			FlowQueryResult.safeParse({
				rows: [],
				total: 0,
				kpis: {
					bytesIn: 0,
					bytesOut: 0,
					destinations: 0,
					newToday: 0,
					lossyWindows: 0,
				},
				globe: { points: [], arcs: [] },
				diagram: { nodes: [], links: [] },
			}).success,
		).toBe(true);
		expect(
			NetflowsStatus.safeParse({
				enabled: false,
				learningUntil: null,
				sources: { ct: "off", ctdump: "off", pcap: "off" },
				prereq: {
					brNetfilter: true,
					acct: true,
					timestamp: true,
					packages: true,
					units: true,
				},
				geoip: { country: "missing", asn: { state: "missing" } },
				lastLossy: [],
				counters: { parseErrors: 0, dropped: 0, unmatchedDns: 0 },
			}).success,
		).toBe(true);
	});
});
