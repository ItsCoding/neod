import { describe, expect, test } from "vitest";
import { isValidCidr, networkOf } from "./network.js";

const lan = "192.168.1.0/24";
const of = (
	ip: string | undefined,
	over: Partial<Parameters<typeof networkOf>[0]> = {},
) => networkOf({ ip, ingress: "main", lanCidr: lan, extraLan: [], ...over });

describe("networkOf", () => {
	test("the tunnel listener is the Internet whatever address it carries", () => {
		expect(of("192.168.1.5", { ingress: "tunnel" })).toBe("internet");
		expect(of("127.0.0.1", { ingress: "tunnel" })).toBe("internet");
		expect(of("100.101.102.103", { ingress: "tunnel" })).toBe("internet");
	});

	test("Tailscale v4 and v6", () => {
		expect(of("100.101.102.103")).toBe("tailscale");
		expect(of("100.64.0.1")).toBe("tailscale");
		expect(of("100.127.255.254")).toBe("tailscale");
		expect(of("fd7a:115c:a1e0::1")).toBe("tailscale");
		expect(of("::ffff:100.101.102.103")).toBe("tailscale");
	});

	test("just outside the Tailscale range is not Tailscale", () => {
		expect(of("100.63.255.255")).toBe("internet");
		expect(of("100.128.0.1")).toBe("internet");
	});

	test("the LAN's own network, plain and IPv4-mapped", () => {
		expect(of("192.168.1.5")).toBe("lan");
		expect(of("::ffff:192.168.1.5")).toBe("lan");
		expect(of("192.168.50.5")).toBe("internet");
	});

	test("loopback and link-local are the LAN", () => {
		expect(of("127.0.0.1")).toBe("lan");
		expect(of("::1")).toBe("lan");
		expect(of("::ffff:127.0.0.1")).toBe("lan");
		expect(of("fe80::1")).toBe("lan");
		expect(of("febf::1")).toBe("lan");
		expect(of("fec0::1")).toBe("internet");
	});

	test("another private range is the Internet", () => {
		expect(of("192.168.9.9")).toBe("internet");
		expect(of("172.16.0.4")).toBe("internet");
	});

	test("without a known LAN network only loopback and link-local are LAN", () => {
		expect(of("192.168.1.5", { lanCidr: null })).toBe("internet");
		expect(of("127.0.0.1", { lanCidr: null })).toBe("lan");
	});

	test("extra LAN ranges count, v4 and v6", () => {
		expect(of("192.168.9.9", { extraLan: ["192.168.9.0/24"] })).toBe("lan");
		expect(of("192.168.10.9", { extraLan: ["192.168.9.0/24"] })).toBe(
			"internet",
		);
		expect(of("fd00::5", { extraLan: ["fd00::/64"] })).toBe("lan");
	});

	test("an extra range never turns a Tailscale address into LAN", () => {
		expect(of("100.101.102.103", { extraLan: ["100.64.0.0/10"] })).toBe(
			"tailscale",
		);
	});

	test("an unreadable or missing address is the Internet", () => {
		expect(of(undefined)).toBe("internet");
		expect(of("unknown")).toBe("internet");
		expect(of("")).toBe("internet");
		expect(of("999.1.1.1")).toBe("internet");
	});

	test("a broken LAN cidr counts for nothing", () => {
		expect(of("192.168.1.5", { lanCidr: "not-a-cidr" })).toBe("internet");
	});
});

describe("isValidCidr", () => {
	test("accepts real ranges and refuses the rest", () => {
		expect(isValidCidr("192.168.9.0/24")).toBe(true);
		expect(isValidCidr("fd00::/64")).toBe(true);
		expect(isValidCidr("192.168.9.0/33")).toBe(false);
		expect(isValidCidr("192.168.9.0")).toBe(false);
		expect(isValidCidr("999.1.1.1/24")).toBe(false);
		expect(isValidCidr("evil/8")).toBe(false);
	});
});
