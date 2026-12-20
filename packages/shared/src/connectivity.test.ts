import { describe, expect, test } from "vitest";
import {
	addToHistogram,
	checkProbeUrl,
	DEFAULT_TARGETS,
	emptyHistogram,
	HIST_BINS,
	HIST_EDGES,
	histogramIndex,
	isStrictIpv4,
	percentileOf,
	TargetInput,
} from "./connectivity.js";

const tcp = {
	name: "NAS web",
	kind: "tcp" as const,
	group: "network" as const,
	host: "192.168.1.20",
	port: 443,
};

describe("TargetInput", () => {
	test("every default target is valid and has a unique id and name", () => {
		const ids = new Set<string>();
		const names = new Set<string>();
		for (const d of DEFAULT_TARGETS) {
			const parsed = TargetInput.safeParse(d.input);
			expect(parsed.success, d.id).toBe(true);
			ids.add(d.id);
			names.add(d.input.name);
		}
		expect(ids.size).toBe(DEFAULT_TARGETS.length);
		expect(names.size).toBe(DEFAULT_TARGETS.length);
	});

	test("the defaults put three targets in the internet group, as the quorum of 2 of 3 expects", () => {
		expect(
			DEFAULT_TARGETS.filter((d) => d.input.group === "internet"),
		).toHaveLength(3);
	});

	test("an https target may declare the one status that counts as up, no other kind may, and the default web check expects 204", () => {
		const https = {
			name: "Web",
			kind: "https" as const,
			group: "network" as const,
			url: "https://example.com/ping",
		};
		expect(TargetInput.parse(https).expectStatus).toBeNull();
		expect(
			TargetInput.parse({ ...https, expectStatus: 200 }).expectStatus,
		).toBe(200);
		for (const bad of [99, 600, 2.5])
			expect(
				TargetInput.safeParse({ ...https, expectStatus: bad }).success,
			).toBe(false);
		expect(TargetInput.safeParse({ ...tcp, expectStatus: 204 }).success).toBe(
			false,
		);
		expect(
			DEFAULT_TARGETS.find((d) => d.id === "default-https")?.input,
		).toMatchObject({ expectStatus: 204 });
	});

	test("fills the interval, timeout and threshold", () => {
		const parsed = TargetInput.parse(tcp);
		expect(parsed).toMatchObject({
			intervalSec: 30,
			timeoutMs: 3000,
			threshold: 3,
			enabled: true,
			url: null,
			query: null,
			builtin: null,
		});
	});

	test.each([
		["icmp without a host", { name: "x", kind: "icmp", group: "internet" }],
		["tcp without a port", { ...tcp, port: null }],
		["https without a url", { name: "x", kind: "https", group: "network" }],
		["dns without a query", { name: "x", kind: "dns", group: "network" }],
		["builtin without a key", { name: "x", kind: "builtin", group: "service" }],
		["a port on an icmp target", { ...tcp, kind: "icmp" }],
		[
			"a builtin that votes on the internet",
			{ name: "x", kind: "builtin", group: "internet", builtin: "nas" },
		],
		[
			"a timeout as long as the interval",
			{ ...tcp, intervalSec: 5, timeoutMs: 5000 },
		],
		["an interval below 5 seconds", { ...tcp, intervalSec: 1 }],
		["a threshold of 0", { ...tcp, threshold: 0 }],
		["an unknown field", { ...tcp, command: "ping" }],
		["a name with a control character", { ...tcp, name: "a\nb" }],
		["an empty name", { ...tcp, name: "  " }],
		["a host with a port", { ...tcp, host: "10.0.0.1:80" }],
		["a host that is a url", { ...tcp, host: "http://10.0.0.1" }],
		["a host with a space", { ...tcp, host: "a b" }],
		["a host that is an IPv6 address", { ...tcp, host: "::1" }],
		["an IPv4 with a leading zero", { ...tcp, host: "010.0.0.1" }],
		["an IPv4 with a part over 255", { ...tcp, host: "1.2.3.256" }],
		["a shell word as host", { ...tcp, host: "a;rm" }],
	])("refuses %s", (_what, input) => {
		expect(TargetInput.safeParse(input).success).toBe(false);
	});

	test("accepts a host name and lower-cases it", () => {
		const parsed = TargetInput.parse({ ...tcp, host: "NAS.Home.Arpa" });
		expect(parsed.host).toBe("nas.home.arpa");
	});

	test("a dns target may ask the host's own resolver (no host) or a named one", () => {
		expect(
			TargetInput.safeParse({
				name: "r",
				kind: "dns",
				group: "network",
				query: "example.com",
			}).success,
		).toBe(true);
		expect(
			TargetInput.safeParse({
				name: "r",
				kind: "dns",
				group: "network",
				host: "9.9.9.9",
				query: "example.com",
			}).success,
		).toBe(true);
	});
});

describe("checkProbeUrl", () => {
	test("accepts https with a name or an IPv4 literal", () => {
		expect(checkProbeUrl("https://example.com/health?x=1")).toBeNull();
		expect(checkProbeUrl("https://192.168.1.1:8443/")).toBeNull();
	});
	test.each([
		"http://example.com",
		"ftp://example.com",
		"https://user:pw@example.com",
		"https://[::1]/",
		"https://exa mple.com",
		"example.com",
		"https://",
		`https://example.com/${"a".repeat(2100)}`,
	])("refuses %s", (url) => {
		expect(checkProbeUrl(url)).not.toBeNull();
	});
	test("WHATWG normalisation of a numeric host is not a way around the IPv4 rule", () => {
		// `2130706433` parses to 127.0.0.1: the dotted form is what is checked later, it is a valid literal here
		expect(checkProbeUrl("https://2130706433/")).toBeNull();
		expect(new URL("https://2130706433/").hostname).toBe("127.0.0.1");
	});
});

describe("isStrictIpv4", () => {
	test("is strict about leading zeros and ranges", () => {
		expect(isStrictIpv4("1.1.1.1")).toBe(true);
		expect(isStrictIpv4("0.0.0.0")).toBe(true);
		expect(isStrictIpv4("01.1.1.1")).toBe(false);
		expect(isStrictIpv4("1.1.1")).toBe(false);
		expect(isStrictIpv4("1.1.1.300")).toBe(false);
	});
});

describe("latency histogram", () => {
	test("puts a latency in the first bin whose edge is not below it", () => {
		expect(histogramIndex(0.4)).toBe(0);
		expect(histogramIndex(1)).toBe(0);
		expect(histogramIndex(1.1)).toBe(1);
		expect(histogramIndex(10_000)).toBe(HIST_EDGES.length - 1);
		expect(histogramIndex(10_001)).toBe(HIST_EDGES.length);
	});

	test("percentiles are the upper edge of the bin and merge by adding", () => {
		const a = emptyHistogram();
		const b = emptyHistogram();
		// 10 samples at 4 ms (bin edge 5) in a, 10 at 90 ms (bin edge 100) in b
		a[histogramIndex(4)] = 10;
		b[histogramIndex(90)] = 10;
		expect(percentileOf(a, 0.5)).toBe(5);
		const merged = emptyHistogram();
		addToHistogram(merged, a);
		addToHistogram(merged, b);
		expect(merged.reduce((s, n) => s + n, 0)).toBe(20);
		expect(percentileOf(merged, 0.5)).toBe(5);
		expect(percentileOf(merged, 0.55)).toBe(100);
		expect(percentileOf(merged, 0.95)).toBe(100);
	});

	test("an empty histogram has no percentile, and the slow bin answers with the last edge", () => {
		expect(percentileOf(emptyHistogram(), 0.5)).toBeNull();
		const slow = emptyHistogram();
		slow[HIST_BINS - 1] = 3;
		expect(percentileOf(slow, 0.99)).toBe(10_000);
	});
});
