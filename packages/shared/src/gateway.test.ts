import { describe, expect, test } from "vitest";
import {
	BaseDomain,
	CloudflareToken,
	GatewayLabel,
	GatewayNames,
	GatewayRoute,
	internalHost,
	internalUrl,
	ownerSlotOf,
	panelOrigin,
	RouteAccess,
	RouteOwner,
	RouteUpstream,
	zoneOf,
} from "./gateway.js";

const HOSTILE = [
	"a b",
	'a"b',
	"a'b",
	"$(id)",
	"`id`",
	"a\nb",
	"a\u0000b",
	"x{file./etc/shadow}",
	"x{env.HOME}",
	"{",
	"}",
	"a;b",
	"a,b",
	"a=b",
	"../x",
	"a/b",
	"-lead",
	"trail-",
	"ünï",
	"A",
	"",
	"a".repeat(64),
	"a".repeat(250),
	"xn--abc",
	"neo",
	"a.b",
];

describe("GatewayLabel", () => {
	test.each(["lab", "a", "app-1", "x9", "a".repeat(63)])(
		"%s is accepted",
		(v) => {
			expect(GatewayLabel.safeParse(v).success).toBe(true);
		},
	);

	test.each(HOSTILE)("%j is refused", (v) => {
		expect(GatewayLabel.safeParse(v).success).toBe(false);
	});

	test("upper case, a 64-character label, punycode and the reserved name are refused with a reason", () => {
		expect(GatewayLabel.safeParse("Lab").success).toBe(false);
		expect(GatewayLabel.safeParse("a".repeat(64)).success).toBe(false);
		const xn = GatewayLabel.safeParse("xn--nxasmq6b");
		expect(xn.success).toBe(false);
		expect(xn.error?.issues[0]?.message).toContain("xn--");
		const reserved = GatewayLabel.safeParse("neo");
		expect(reserved.success).toBe(false);
		expect(reserved.error?.issues[0]?.message).toContain("reserved");
	});
});

describe("BaseDomain", () => {
	test.each(["example.net", "example.test", "a.b.example.com", "x-y.io"])(
		"%s is accepted",
		(v) => {
			expect(BaseDomain.safeParse(v).success).toBe(true);
		},
	);

	test.each([
		"localhost",
		"Example.Net",
		"example.net.",
		".example.net",
		"trash..zone",
		"trash.123",
		"-a.com",
		"a-.com",
		"trash zone.com",
		"a.com\nb.com",
		"x{env.HOME}.com",
		"x.com/../y",
		"x.com:443",
		"münchen.de",
		`${"a".repeat(64)}.com`,
		`${"a.".repeat(100)}com`,
		"",
		"a.b",
	])("%j is refused", (v) => {
		const r = BaseDomain.safeParse(v);
		// "a.b" is two labels and a TLD of one letter: refused by the TLD rule.
		expect(r.success).toBe(false);
	});
});

describe("GatewayNames and the host helpers", () => {
	const names = GatewayNames.parse({ base: "example.net", sub: "lab" });

	test("the zone, hosts and urls", () => {
		expect(zoneOf(names)).toBe("lab.example.net");
		expect(internalHost("grafana", names)).toBe("grafana.lab.example.net");
		expect(internalUrl("grafana", names)).toBe(
			"https://grafana.lab.example.net",
		);
		expect(panelOrigin(names)).toBe("https://neo.lab.example.net");
	});

	test("unknown keys, a bad sub and a bad base are refused", () => {
		expect(
			GatewayNames.safeParse({ base: "example.net", sub: "lab", x: 1 }).success,
		).toBe(false);
		expect(
			GatewayNames.safeParse({ base: "example.net", sub: "a.b" }).success,
		).toBe(false);
		expect(
			GatewayNames.safeParse({ base: "{env.X}.com", sub: "lab" }).success,
		).toBe(false);
	});
});

describe("CloudflareToken", () => {
	test("a token is word characters only", () => {
		expect(CloudflareToken.safeParse("a".repeat(40)).success).toBe(true);
		expect(CloudflareToken.safeParse("abc_DEF-123456789012345").success).toBe(
			true,
		);
	});

	test.each([
		"short",
		`${"a".repeat(30)} x`,
		`${"a".repeat(30)}\n`,
		`${"a".repeat(30)}{file./etc/passwd}`,
		`${"a".repeat(30)}"`,
		"a".repeat(201),
	])("%j is refused", (v) => {
		expect(CloudflareToken.safeParse(v).success).toBe(false);
	});
});

describe("routes", () => {
	test("an upstream is an IPv4 literal with a port", () => {
		const ok = {
			host: "192.168.1.9",
			port: 8080,
			scheme: "http",
			tlsInsecure: false,
		};
		expect(RouteUpstream.safeParse(ok).success).toBe(true);
		for (const host of [
			"grafana",
			"1.2.3",
			"::1",
			"1.2.3.4:80",
			"x{env.A}",
			"1.2.3.4\n",
		]) {
			expect(RouteUpstream.safeParse({ ...ok, host }).success, host).toBe(
				false,
			);
		}
		for (const port of [0, 65536, 1.5, "80"]) {
			expect(
				RouteUpstream.safeParse({ ...ok, port }).success,
				String(port),
			).toBe(false);
		}
		expect(
			RouteUpstream.safeParse({ ...ok, scheme: "http", tlsInsecure: true })
				.success,
		).toBe(false);
		expect(
			RouteUpstream.safeParse({ ...ok, scheme: "https", tlsInsecure: true })
				.success,
		).toBe(true);
	});

	test("a server name is a host name of an https upstream, never an IP, a placeholder or text with spaces", () => {
		const https = {
			host: "192.168.1.9",
			port: 443,
			scheme: "https",
			tlsInsecure: false,
		};
		expect(
			RouteUpstream.safeParse({ ...https, serverName: "nas.example.com" })
				.success,
		).toBe(true);
		for (const serverName of [
			"",
			"192.168.1.9",
			"{env.HOME}",
			"a b",
			"nas/x",
			"NAS.example.com",
			"nas.example.com.",
			"-nas.example.com",
			`${"a".repeat(64)}.example.com`,
			"a\n",
		]) {
			expect(
				RouteUpstream.safeParse({ ...https, serverName }).success,
				serverName,
			).toBe(false);
		}
		expect(
			RouteUpstream.safeParse({
				...https,
				scheme: "http",
				serverName: "nas.example.com",
			}).success,
		).toBe(false);
	});

	test("access kinds; cidrs are IPv4 CIDRs, 1 to 16 of them", () => {
		expect(RouteAccess.safeParse({ kind: "any" }).success).toBe(true);
		expect(
			RouteAccess.safeParse({ kind: "cidrs", cidrs: ["10.0.0.0/8"] }).success,
		).toBe(true);
		expect(RouteAccess.safeParse({ kind: "cidrs", cidrs: [] }).success).toBe(
			false,
		);
		expect(
			RouteAccess.safeParse({
				kind: "cidrs",
				cidrs: Array(17).fill("10.0.0.0/8"),
			}).success,
		).toBe(false);
		for (const bad of [
			"10.0.0.0",
			"10.0.0.0/33",
			"x{env.A}/8",
			"10.0.0.0/8 ",
			"::/0",
		]) {
			expect(
				RouteAccess.safeParse({ kind: "cidrs", cidrs: [bad] }).success,
				bad,
			).toBe(false);
		}
		expect(RouteAccess.safeParse({ kind: "wide" }).success).toBe(false);
	});

	test("owners", () => {
		expect(RouteOwner.safeParse({ kind: "panel" }).success).toBe(true);
		expect(
			RouteOwner.safeParse({
				kind: "machine",
				uuid: "d4c2a6e0-8b52-4a3e-9b57-0a6d6f8f1c11",
			}).success,
		).toBe(true);
		expect(
			RouteOwner.safeParse({ kind: "machine", uuid: "nope" }).success,
		).toBe(false);
		expect(RouteOwner.safeParse({ kind: "stack", id: "media_1" }).success).toBe(
			true,
		);
		expect(RouteOwner.safeParse({ kind: "stack", id: "../x" }).success).toBe(
			false,
		);
	});

	test("a stack or machine owner may carry a slot; nothing else may", () => {
		const uuid = "d4c2a6e0-8b52-4a3e-9b57-0a6d6f8f1c11";
		expect(
			RouteOwner.safeParse({ kind: "stack", id: "media", slot: "a1" }).success,
		).toBe(true);
		expect(
			RouteOwner.safeParse({ kind: "machine", uuid, slot: "0123456789abcdef" })
				.success,
		).toBe(true);
		// 17 characters, upper case, empty, and a character outside a-z0-9 are refused
		for (const slot of ["0123456789abcdefg", "A1", "", "a-b", "a_b"]) {
			expect(
				RouteOwner.safeParse({ kind: "stack", id: "media", slot }).success,
				slot,
			).toBe(false);
			expect(
				RouteOwner.safeParse({ kind: "machine", uuid, slot }).success,
				slot,
			).toBe(false);
		}
		// panel, app and vscode routes have no slots (strict objects)
		for (const owner of [
			{ kind: "panel" },
			{ kind: "app", id: "abcdefghijkl" },
			{ kind: "vscode", id: "host" },
		])
			expect(
				RouteOwner.safeParse({ ...owner, slot: "a" }).success,
				owner.kind,
			).toBe(false);
	});

	test("ownerSlotOf is the slot, or an empty string when the owner has none", () => {
		expect(ownerSlotOf({ kind: "stack", id: "media", slot: "a1" })).toBe("a1");
		expect(ownerSlotOf({ kind: "stack", id: "media" })).toBe("");
		expect(
			ownerSlotOf({
				kind: "machine",
				uuid: "d4c2a6e0-8b52-4a3e-9b57-0a6d6f8f1c11",
			}),
		).toBe("");
		expect(ownerSlotOf({ kind: "panel" })).toBe("");
		expect(ownerSlotOf({ kind: "app", id: "abcdefghijkl" })).toBe("");
	});

	test("a route with a label that has a placeholder is refused before it reaches any builder", () => {
		const route = {
			id: "abcdefghij12",
			label: "x{env.HOME}",
			listener: "internal",
			owner: { kind: "panel" },
			upstream: {
				host: "127.0.0.1",
				port: 8080,
				scheme: "http",
				tlsInsecure: false,
			},
			access: { kind: "any" },
			createdAt: 1,
			updatedAt: 1,
		};
		expect(GatewayRoute.safeParse(route).success).toBe(false);
		expect(GatewayRoute.safeParse({ ...route, label: "app" }).success).toBe(
			true,
		);
	});
});
