import { describe, expect, test } from "vitest";
import { classifyIp, inPrefix, isLocatable, scopeOf } from "./scope.js";

describe("classifyIp", () => {
	test.each([
		["8.8.8.8", "public"],
		["140.82.121.4", "public"],
		["10.1.2.3", "private"],
		["172.16.0.1", "private"],
		["172.31.255.255", "private"],
		["172.32.0.1", "public"],
		["192.168.1.1", "private"],
		["127.0.0.1", "loopback"],
		["169.254.1.1", "linklocal"],
		["100.64.0.1", "tailscale"],
		["100.127.255.254", "tailscale"],
		["100.128.0.1", "public"],
		["224.0.0.251", "multicast"],
		["0.0.0.0", "unspecified"],
		["255.255.255.255", "unspecified"],
		["::1", "loopback"],
		["::", "unspecified"],
		["fe80::1", "linklocal"],
		["fd00::10", "private"],
		["fc00::1", "private"],
		["fd7a:115c:a1e0::1", "tailscale"],
		["ff02::1", "multicast"],
		["2606:4700::6810:84e5", "public"],
		["::ffff:10.0.0.1", "private"],
		["::ffff:8.8.8.8", "public"],
		["not an ip", "unspecified"],
	])("%s is %s", (ip, expected) => {
		expect(classifyIp(ip)).toBe(expected);
	});

	test("only public addresses are looked up", () => {
		expect(isLocatable("8.8.8.8")).toBe(true);
		for (const ip of [
			"10.0.0.1",
			"127.0.0.1",
			"100.64.1.1",
			"fe80::1",
			"fd7a:115c:a1e0::5",
			"169.254.0.1",
		])
			expect(isLocatable(ip), ip).toBe(false);
	});
});

describe("inPrefix and the LAN's global addresses (M6)", () => {
	test("v4 and v6 prefixes", () => {
		expect(inPrefix("192.168.1.9", "192.168.1.2/24")).toBe(true);
		expect(inPrefix("192.168.2.9", "192.168.1.2/24")).toBe(false);
		expect(inPrefix("2001:db8:1:2:aaaa::7", "2001:db8:1:2::1/64")).toBe(true);
		expect(inPrefix("2001:db8:1:3::7", "2001:db8:1:2::1/64")).toBe(false);
		// a v4 address is never in a v6 prefix, and a prefix that is too short to mean "the LAN" matches nothing
		expect(inPrefix("1.2.3.4", "2001:db8:1:2::1/64")).toBe(false);
		expect(inPrefix("8.8.8.8", "0.0.0.0/0")).toBe(false);
		expect(inPrefix("2606:4700::1", "::/0")).toBe(false);
		expect(inPrefix("8.8.8.8", "garbage")).toBe(false);
	});

	test("an address inside a prefix of the host's interfaces is the LAN, not the internet", () => {
		const ctx = {
			isHostIp: () => false,
			isContainerIp: () => false,
			isLanIp: (ip: string) => inPrefix(ip, "2001:db8:1:2::1/64"),
		};
		expect(scopeOf("2001:db8:1:2:1c2d::9", ctx)).toBe("lan");
		expect(scopeOf("2606:4700::6810:84e5", ctx)).toBe("internet");
	});
});

describe("scopeOf", () => {
	const ctx = {
		isHostIp: (ip: string) => ip === "192.168.1.2" || ip === "172.30.0.1",
		isContainerIp: (ip: string) => ip.startsWith("172.21."),
	};
	test("the host, a container, the tailnet, the LAN and the internet", () => {
		expect(scopeOf("127.0.0.1", ctx)).toBe("host");
		expect(scopeOf("192.168.1.2", ctx)).toBe("host");
		expect(scopeOf("172.30.0.1", ctx)).toBe("host");
		expect(scopeOf("172.21.0.2", ctx)).toBe("container");
		expect(scopeOf("100.101.102.103", ctx)).toBe("tailscale");
		expect(scopeOf("fd7a:115c:a1e0::2", ctx)).toBe("tailscale");
		expect(scopeOf("192.168.1.50", ctx)).toBe("lan");
		expect(scopeOf("fd00::50", ctx)).toBe("lan");
		expect(scopeOf("8.8.8.8", ctx)).toBe("internet");
	});
});
