import { describe, expect, test } from "vitest";
import { lanOf, sweepRefusal, sweepTargets } from "./subnet.js";

const br0 = {
	name: "br0",
	address: "192.168.1.10",
	prefix: 24,
	mac: "aa:aa:aa:aa:aa:aa",
};
const eth0 = {
	name: "eth0",
	address: "192.168.1.20",
	prefix: 24,
	mac: "bb:bb:bb:bb:bb:bb",
};

describe("lanOf", () => {
	test("prefers br0, else the interface of the default route", () => {
		expect(lanOf([eth0, br0], { iface: "eth0" })).toEqual({
			iface: "br0",
			address: "192.168.1.10",
			prefix: 24,
			network: "192.168.1.0",
			broadcast: "192.168.1.255",
		});
		expect(lanOf([eth0], { iface: "eth0" })?.iface).toBe("eth0");
	});

	test("null without br0 and a route to a known interface", () => {
		expect(lanOf([eth0], null)).toBeNull();
		expect(lanOf([eth0], { iface: "wlan0" })).toBeNull();
		expect(lanOf([], null)).toBeNull();
	});

	test("network and broadcast of an odd prefix", () => {
		const lan = lanOf([{ ...br0, address: "172.20.5.77", prefix: 22 }], null);
		expect(lan).toMatchObject({
			network: "172.20.4.0",
			broadcast: "172.20.7.255",
		});
	});
});

describe("sweepTargets", () => {
	test("a /24 has 253 targets without .0, .255 and neod's own address, ascending", () => {
		const lan = lanOf([br0], null);
		if (!lan) throw new Error("no lan");
		const targets = sweepTargets(lan);
		expect(targets).toHaveLength(253);
		expect(targets[0]).toBe("192.168.1.1");
		expect(targets.at(-1)).toBe("192.168.1.254");
		expect(targets).not.toContain("192.168.1.0");
		expect(targets).not.toContain("192.168.1.255");
		expect(targets).not.toContain("192.168.1.10");
		const last = targets.map((t) => Number(t.split(".")[3]));
		expect(last).toEqual([...last].sort((a, b) => a - b));
	});

	test("a /22 has 1021 targets, a /31 and /32 none", () => {
		const big = lanOf([{ ...br0, prefix: 22 }], null);
		expect(big && sweepTargets(big)).toHaveLength(1021);
		const p2p = lanOf([{ ...br0, prefix: 31 }], null);
		expect(p2p && sweepTargets(p2p)).toEqual([]);
		const host = lanOf([{ ...br0, prefix: 32 }], null);
		expect(host && sweepTargets(host)).toEqual([]);
	});
});

describe("sweepRefusal", () => {
	test("a /24 and a /22 in a private range are swept", () => {
		for (const prefix of [24, 22]) {
			const lan = lanOf([{ ...br0, prefix }], null);
			expect(lan && sweepRefusal(lan)).toBeNull();
		}
	});

	test("a /21 is refused", () => {
		const lan = lanOf([{ ...br0, prefix: 21 }], null);
		expect(lan && sweepRefusal(lan)).toMatch(/larger than \/22/);
	});

	test.each([
		["8.8.8.8", false],
		["100.64.0.5", false],
		["172.15.0.1", false],
		["172.32.0.1", false],
		["192.169.0.1", false],
		["10.0.0.5", true],
		["172.16.0.5", true],
		["172.31.255.5", true],
		["192.168.1.5", true],
	])("address %s", (address, ok) => {
		const lan = lanOf([{ ...br0, address, prefix: 24 }], null);
		const refusal = lan && sweepRefusal(lan);
		if (ok) expect(refusal).toBeNull();
		else expect(refusal).toMatch(/not a private range/);
	});
});
