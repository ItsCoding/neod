import { describe, expect, test } from "vitest";
import {
	checkAdvertiseRoutes,
	DnsUpstream,
	GuideStep,
	ipv4Range,
	isCidr,
	isForwardable,
	isHelperSafeRoute,
	isPrivateAddress,
	isPrivateIpv4,
	isTailscaleIpv4,
	isTailscaleIpv6,
	normalizeAdvertiseRoute,
	parseAdvertiseRoutes,
	parseTailscalePrefs,
	parseTailscaleStatus,
	RouterKind,
	routeOverlaps,
	routeProblem,
	TailscaleSetRoutesInput,
	TailscaleStatus,
	withRouteOverlaps,
} from "./network.js";

const running: TailscaleStatus = {
	installed: true,
	backend: "running",
	ipv4: "100.64.0.7",
	ipv6: "fd7a:115c:a1e0::7",
	dnsName: "neo.example-tailnet.ts.net",
	tailnet: "example-tailnet.ts.net",
	authUrl: null,
	health: [],
	version: "1.78.1",
	acceptRoutes: false,
	advertisedByPeers: [],
	advertised: [],
	advertisedKnown: false,
	advertisedOther: [],
	advertisedExitNode: false,
	lanCidr: null,
	peers: [],
};
const needsLogin: TailscaleStatus = {
	installed: true,
	backend: "needs-login",
	ipv4: null,
	ipv6: null,
	dnsName: null,
	tailnet: null,
	authUrl: "https://login.tailscale.com/a/abcdef0123",
	health: ["Tailscale is stopped."],
	version: "1.78.1",
	acceptRoutes: null,
	advertisedByPeers: [],
	advertised: [],
	advertisedKnown: false,
	advertisedOther: [],
	advertisedExitNode: false,
	lanCidr: null,
	peers: [],
};
const stopped: TailscaleStatus = {
	...needsLogin,
	backend: "stopped",
	authUrl: null,
	health: [],
};
const missing: TailscaleStatus = {
	installed: false,
	backend: "unknown",
	ipv4: null,
	ipv6: null,
	dnsName: null,
	tailnet: null,
	authUrl: null,
	health: [],
	version: null,
	acceptRoutes: null,
	advertisedByPeers: [],
	advertised: [],
	advertisedKnown: false,
	advertisedOther: [],
	advertisedExitNode: false,
	lanCidr: null,
	peers: [],
};

describe("TailscaleStatus", () => {
	test.each([
		["running", running],
		["needs-login", needsLogin],
		["stopped", stopped],
		["not installed", missing],
	])("accepts the %s status", (_name, status) => {
		expect(TailscaleStatus.safeParse(status).success).toBe(true);
	});

	test.each([
		["an ipv4 outside 100.64.0.0/10", { ipv4: "192.168.1.5" }],
		["an ipv4 just below the range", { ipv4: "100.63.255.255" }],
		["an ipv4 just above the range", { ipv4: "100.128.0.1" }],
		["an ipv4 with a leading zero", { ipv4: "100.064.0.7" }],
		["a hostname as ipv4", { ipv4: "evil.example" }],
		["an ipv6 outside the tailnet prefix", { ipv6: "fe80::1" }],
		["a dns name with a slash", { dnsName: "neo/../x" }],
		["a dns name with a space", { dnsName: "neod lab.example-tailnet.ts.net" }],
		["a dns name with a placeholder", { dnsName: "{file./etc/shadow}" }],
		["a tailnet name with a newline", { tailnet: "a\nb" }],
		["an http login link", { authUrl: "http://login.tailscale.com/a/x" }],
		["a javascript link", { authUrl: "javascript:alert(1)" }],
		["a version with spaces", { version: "1.0; rm -rf" }],
		["a backend that is not one of ours", { backend: "Running" }],
		["an unknown field", { extra: 1 }],
		["a 21st health line", { health: Array.from({ length: 21 }, () => "x") }],
	])("refuses %s", (_name, patch) => {
		expect(TailscaleStatus.safeParse({ ...running, ...patch }).success).toBe(
			false,
		);
	});
});

describe("tailscale address ranges", () => {
	test("100.64.0.0/10 and fd7a:115c:a1e0::/48 only", () => {
		expect(isTailscaleIpv4("100.64.0.0")).toBe(true);
		expect(isTailscaleIpv4("100.127.255.255")).toBe(true);
		expect(isTailscaleIpv4("100.128.0.0")).toBe(false);
		expect(isTailscaleIpv4("10.0.0.1")).toBe(false);
		expect(isTailscaleIpv4("100.64.0.256")).toBe(false);
		expect(isTailscaleIpv6("fd7a:115c:a1e0:ab12::1")).toBe(true);
		expect(isTailscaleIpv6("fd7a:115c:a1e1::1")).toBe(false);
		expect(isTailscaleIpv6("not an address")).toBe(false);
	});
});

describe("LAN mode helpers", () => {
	test.each([
		["1.1.1.1", true],
		["192.168.1.1", true],
		["2606:4700:4700::1111", true],
		["fd00::1", true],
		["127.0.0.1", false],
		["127.0.0.53", false],
		["0.0.0.0", false],
		["169.254.1.1", false],
		["224.0.0.1", false],
		["255.255.255.255", false],
		["::", false],
		["::1", false],
		["fe80::1", false],
		["ff02::1", false],
		["::ffff:127.0.0.1", false],
		["fe80::1%eth0", false],
		["dns.example.com", false],
		["1.1.1.1\n", false],
		["", false],
	])("isForwardable(%j) is %s", (address, expected) => {
		expect(isForwardable(address)).toBe(expected);
		expect(DnsUpstream.safeParse(address).success).toBe(expected);
	});

	test.each([
		["10.0.0.1", true],
		["172.16.0.1", true],
		["172.31.255.1", true],
		["172.32.0.1", false],
		["192.168.1.1", true],
		["192.169.1.1", false],
		["100.64.0.7", false],
		["8.8.8.8", false],
		["fd00::1", false],
	])("isPrivateIpv4(%s) is %s", (address, expected) => {
		expect(isPrivateIpv4(address)).toBe(expected);
	});

	test("isPrivateAddress knows unique-local IPv6", () => {
		expect(isPrivateAddress("fd00::1")).toBe(true);
		expect(isPrivateAddress("2606:4700::1")).toBe(false);
		expect(isPrivateAddress("10.1.1.1")).toBe(true);
	});

	test("the guide schema is strict text", () => {
		expect(
			GuideStep.safeParse({
				title: "t",
				body: "b",
				values: [{ label: "l", value: "v" }],
				caution: null,
				extra: 1,
			}).success,
		).toBe(false);
		expect(RouterKind.safeParse("fritzbox").success).toBe(false);
	});
});

describe("advertised subnet routes", () => {
	const withRoutes: TailscaleStatus = {
		...running,
		acceptRoutes: false,
		advertisedByPeers: [
			{
				peer: "reverse-proxy",
				routes: [{ cidr: "10.10.0.0/24", overlaps: [] }],
			},
		],
	};

	test("a route of a peer is accepted with its overlaps empty", () => {
		expect(TailscaleStatus.safeParse(withRoutes).success).toBe(true);
	});

	test.each([
		["a route that is not a network", { cidr: "10.10.0.0/33", overlaps: [] }],
		["a host name as route", { cidr: "reverse-proxy", overlaps: [] }],
		["an unknown field", { cidr: "10.0.0.0/8", overlaps: [], via: "x" }],
	])("refuses %s", (_name, route) => {
		const status = {
			...withRoutes,
			advertisedByPeers: [{ peer: "p", routes: [route] }],
		};
		expect(TailscaleStatus.safeParse(status).success).toBe(false);
	});

	test("refuses a non-boolean acceptRoutes", () => {
		expect(
			TailscaleStatus.safeParse({ ...running, acceptRoutes: "yes" }).success,
		).toBe(false);
	});

	test("isCidr takes IPv4 and IPv6 networks only", () => {
		expect(isCidr("10.10.0.0/24")).toBe(true);
		expect(isCidr("fd00:10::/64")).toBe(true);
		expect(isCidr("10.10.0.0/33")).toBe(false);
		expect(isCidr("10.10.0.0")).toBe(false);
		expect(isCidr("10.10.0.0/24; id")).toBe(false);
	});

	test("parseTailscaleStatus reads the peers' routes, sorted by name", () => {
		const status = parseTailscaleStatus(
			JSON.stringify({
				BackendState: "Running",
				Self: {
					TailscaleIPs: ["100.64.0.7"],
					DNSName: "neo.example-tailnet.ts.net.",
				},
				Peer: {
					n2: {
						HostName: "reverse-proxy",
						DNSName: "reverse-proxy.example-tailnet.ts.net.",
						PrimaryRoutes: ["10.10.0.0/24"],
						AllowedIPs: [
							"100.64.0.12/32",
							"fd7a:115c:a1e0::c/128",
							"10.10.0.0/24",
						],
					},
					n3: {
						HostName: "exit-node",
						AllowedIPs: ["100.64.0.20/32", "0.0.0.0/0", "::/0"],
					},
					n4: {
						HostName: "laptop",
						AllowedIPs: ["100.64.0.21/32"],
					},
					n5: "not a peer",
				},
			}),
		);
		expect(TailscaleStatus.safeParse(status).success).toBe(true);
		expect(status.acceptRoutes).toBeNull();
		expect(status.advertisedByPeers).toEqual([
			{
				peer: "reverse-proxy",
				routes: [{ cidr: "10.10.0.0/24", overlaps: [] }],
			},
		]);
	});

	test("a stopped daemon reports no routes", () => {
		const status = parseTailscaleStatus(
			JSON.stringify({
				BackendState: "Stopped",
				Peer: {
					n2: { HostName: "reverse-proxy", PrimaryRoutes: ["10.10.0.0/24"] },
				},
			}),
		);
		expect(status.advertisedByPeers).toEqual([]);
	});

	test("parseTailscalePrefs reads RouteAll and nothing else", () => {
		expect(parseTailscalePrefs('{"RouteAll": true, "WantRunning": true}')).toBe(
			true,
		);
		expect(parseTailscalePrefs('{"RouteAll": false}')).toBe(false);
		expect(parseTailscalePrefs("{}")).toBeNull();
		expect(parseTailscalePrefs('{"RouteAll": "yes"}')).toBeNull();
		expect(parseTailscalePrefs("<html>")).toBeNull();
		expect(parseTailscalePrefs("null")).toBeNull();
	});

	test("ipv4Range masks the host bits", () => {
		expect(ipv4Range("10.10.0.0/24")).toEqual([
			(10 * 256 + 10) * 65536,
			(10 * 256 + 10) * 65536 + 255,
		]);
		expect(ipv4Range("10.10.0.77/24")).toEqual(ipv4Range("10.10.0.0/24"));
		expect(ipv4Range("fd00::/64")).toBeNull();
	});

	const local = [
		{ label: "LAN 192.168.1.0/24", cidr: "192.168.1.0/24" },
		{ label: "virbr0 192.168.122.0/24", cidr: "192.168.122.0/24" },
		{ label: "Docker pool 172.20.0.0/14", cidr: "172.20.0.0/14" },
	];

	test.each([
		["10.10.0.0/24", []],
		["192.168.1.0/24", ["LAN 192.168.1.0/24"]],
		["192.168.0.0/16", ["LAN 192.168.1.0/24", "virbr0 192.168.122.0/24"]],
		["172.23.5.0/24", ["Docker pool 172.20.0.0/14"]],
		["172.30.0.0/16", []],
		["fd00:10::/64", []],
	])("route %s overlaps %j", (cidr, expected) => {
		expect(routeOverlaps(cidr, local)).toEqual(expected);
	});

	test("withRouteOverlaps fills each route against the local networks", () => {
		const status = withRouteOverlaps(
			{
				...withRoutes,
				advertisedByPeers: [
					{
						peer: "reverse-proxy",
						routes: [
							{ cidr: "10.10.0.0/24", overlaps: [] },
							{ cidr: "192.168.1.0/25", overlaps: [] },
						],
					},
				],
			},
			local,
		);
		expect(status.advertisedByPeers[0]?.routes).toEqual([
			{ cidr: "10.10.0.0/24", overlaps: [] },
			{ cidr: "192.168.1.0/25", overlaps: ["LAN 192.168.1.0/24"] },
		]);
	});
});

describe("the peers of the tailnet", () => {
	test("every peer with its tailnet addresses, named by its DNS name, in name order; the rest is left out", () => {
		const status = parseTailscaleStatus(
			JSON.stringify({
				BackendState: "Running",
				Self: {
					TailscaleIPs: ["100.64.0.1"],
					DNSName: "neo.example-tailnet.ts.net.",
				},
				Peer: {
					a: {
						HostName: "phone",
						DNSName: "phone.example-tailnet.ts.net.",
						TailscaleIPs: [
							"100.101.102.104",
							"fd7a:115c:a1e0::4",
							"192.168.1.5",
							7,
						],
					},
					b: { HostName: "laptop", TailscaleIPs: ["100.101.102.105"] },
					c: { HostName: "no-addresses", TailscaleIPs: ["192.168.1.9"] },
					d: "not an object",
				},
			}),
		);
		expect(status.peers).toEqual([
			{ name: "laptop", ips: ["100.101.102.105"] },
			{
				name: "phone.example-tailnet.ts.net",
				ips: ["100.101.102.104", "fd7a:115c:a1e0::4"],
			},
		]);
		expect(TailscaleStatus.safeParse(status).success).toBe(true);
	});

	test("a daemon that is not running has no peers", () => {
		const status = parseTailscaleStatus(
			JSON.stringify({
				BackendState: "Stopped",
				Peer: { a: { HostName: "x", TailscaleIPs: ["100.101.102.104"] } },
			}),
		);
		expect(status.peers).toEqual([]);
	});
});

describe("normalizeAdvertiseRoute", () => {
	test.each([
		["192.168.1.20", "192.168.1.20/32"],
		["192.168.1.32/29", "192.168.1.32/29"],
		["  192.168.1.0/24 \n", "192.168.1.0/24"],
		["192.168.1.7/32", "192.168.1.7/32"],
	])("%j is %s", (input, cidr) => {
		expect(normalizeAdvertiseRoute(input)).toEqual({ ok: true, cidr });
	});

	test("host bits are refused with the network that was probably meant", () => {
		expect(normalizeAdvertiseRoute("192.168.1.35/29")).toEqual({
			ok: false,
			reason: "host bits are set; did you mean 192.168.1.32/29?",
		});
		expect(normalizeAdvertiseRoute("192.168.1.1/24")).toMatchObject({
			ok: false,
			reason: "host bits are set; did you mean 192.168.1.0/24?",
		});
	});

	test("IPv6 and garbage are refused", () => {
		expect(normalizeAdvertiseRoute("fd00::/64")).toEqual({
			ok: false,
			reason: "only IPv4",
		});
		expect(normalizeAdvertiseRoute("::1")).toMatchObject({ ok: false });
		for (const bad of [
			"",
			"hello",
			"192.168.1",
			"192.168.1.256",
			"192.168.1.1/33",
			"192.168.1.1/",
			"192.168.1.1/8/8",
			"010.168.1.1",
			"192.168.1.1; id",
		]) {
			expect(normalizeAdvertiseRoute(bad)).toEqual({
				ok: false,
				reason: "not an IPv4 address or range",
			});
		}
	});
});

describe("checkAdvertiseRoutes", () => {
	const lan = "192.168.1.0/24";

	test("routes inside the LAN are normalised, deduplicated and sorted numerically", () => {
		expect(
			checkAdvertiseRoutes(
				[
					"192.168.1.100",
					"192.168.1.32/29",
					"192.168.1.9",
					"192.168.1.100/32",
					"192.168.1.9",
				],
				lan,
			),
		).toEqual({
			ok: true,
			routes: ["192.168.1.9/32", "192.168.1.32/29", "192.168.1.100/32"],
		});
		// the same network sorts by prefix length
		expect(
			checkAdvertiseRoutes(["192.168.1.0/25", "192.168.1.0/24"], lan),
		).toEqual({
			ok: true,
			routes: ["192.168.1.0/24", "192.168.1.0/25"],
		});
	});

	test("the whole LAN is allowed", () => {
		expect(checkAdvertiseRoutes(["192.168.1.0/24"], lan)).toEqual({
			ok: true,
			routes: ["192.168.1.0/24"],
		});
	});

	test("an empty list is allowed, with or without a known LAN", () => {
		expect(checkAdvertiseRoutes([], lan)).toEqual({ ok: true, routes: [] });
		expect(checkAdvertiseRoutes([], null)).toEqual({ ok: true, routes: [] });
	});

	test("outside the LAN, wider than the LAN and other networks are refused", () => {
		expect(checkAdvertiseRoutes(["10.10.0.5"], lan)).toEqual({
			ok: false,
			reason: "10.10.0.5/32: not inside the LAN 192.168.1.0/24",
		});
		expect(checkAdvertiseRoutes(["192.168.0.0/16"], lan)).toMatchObject({
			ok: false,
			reason: "192.168.0.0/16: not inside the LAN 192.168.1.0/24",
		});
		expect(
			checkAdvertiseRoutes(["192.168.1.5", "192.168.50.5"], lan),
		).toMatchObject({ ok: false });
	});

	test("the default route is never allowed", () => {
		expect(checkAdvertiseRoutes(["0.0.0.0/0"], lan)).toMatchObject({
			ok: false,
			reason: "0.0.0.0/0: the default route is never allowed",
		});
		expect(checkAdvertiseRoutes(["0.0.0.0/0"], "0.0.0.0/0")).toMatchObject({
			ok: false,
		});
	});

	test("more than 20 routes are refused, 20 are fine", () => {
		const many = (n: number) =>
			Array.from({ length: n }, (_, i) => `192.168.1.${i + 1}`);
		expect(checkAdvertiseRoutes(many(20), lan)).toMatchObject({ ok: true });
		expect(checkAdvertiseRoutes(many(21), lan)).toEqual({
			ok: false,
			reason: "at most 20 routes",
		});
	});

	test("every non-empty list is refused while the LAN is not known", () => {
		expect(checkAdvertiseRoutes(["192.168.1.5"], null)).toEqual({
			ok: false,
			reason: "the LAN network is not known",
		});
	});

	test("a bad entry names itself", () => {
		expect(checkAdvertiseRoutes(["192.168.1.1/24"], lan)).toEqual({
			ok: false,
			reason: "192.168.1.1/24: host bits are set; did you mean 192.168.1.0/24?",
		});
	});
});

describe("routeProblem", () => {
	test("null for a route inside the LAN", () => {
		expect(routeProblem("192.168.1.20/32", "192.168.1.0/24")).toBeNull();
	});
	test("says why a route that is already advertised breaks the rules", () => {
		expect(routeProblem("10.10.0.0/24", "192.168.1.0/24")).toBe(
			"not inside the LAN 192.168.1.0/24",
		);
		expect(routeProblem("0.0.0.0/0", "192.168.1.0/24")).toBe(
			"the default route is never allowed",
		);
		expect(routeProblem("192.168.1.20/32", null)).toBe(
			"the LAN network is not known",
		);
	});
});

describe("isHelperSafeRoute", () => {
	test.each([
		"192.168.1.0/24",
		"10.0.0.0/8",
		"172.16.5.0/24",
		"172.31.255.255/32",
		"192.168.1.7/32",
	])("%s is safe", (cidr) => expect(isHelperSafeRoute(cidr)).toBe(true));
	test.each([
		"8.8.8.8/32",
		"0.0.0.0/0",
		"10.0.0.0/7",
		"192.168.1.1/24",
		"192.168.1.20",
		" 192.168.1.0/24",
		"192.168.1.0/24 ",
		"172.32.0.0/16",
		"172.0.0.0/8",
		"192.169.0.0/16",
		"100.64.0.0/10",
		"fd00::/64",
		"",
		"192.168.1.0/024",
		"192.168.1.0/24,8.8.8.8/32",
	])("%j is not safe", (cidr) => expect(isHelperSafeRoute(cidr)).toBe(false));
});

describe("routes the NUC advertises, read from the CLI", () => {
	const nothing = { known: false, managed: [], other: [], exitNode: false };

	test("parseAdvertiseRoutes: a JSON null is a known empty list; anything unreadable is unknown, not empty", () => {
		expect(parseAdvertiseRoutes({ AdvertiseRoutes: null })).toEqual({
			...nothing,
			known: true,
		});
		expect(parseAdvertiseRoutes({ AdvertiseRoutes: [] })).toEqual({
			...nothing,
			known: true,
		});
		expect(parseAdvertiseRoutes({})).toEqual(nothing);
		expect(parseAdvertiseRoutes(null)).toEqual(nothing);
		expect(parseAdvertiseRoutes("x")).toEqual(nothing);
		expect(parseAdvertiseRoutes([])).toEqual(nothing);
		expect(parseAdvertiseRoutes({ AdvertiseRoutes: "10.0.0.0/8" })).toEqual(
			nothing,
		);
	});

	test("parseAdvertiseRoutes: IPv4 networks are managed; default routes only mark an exit node; the rest is reported, never dropped", () => {
		expect(
			parseAdvertiseRoutes({
				AdvertiseRoutes: [
					"192.168.1.20/32",
					"fd00::/64",
					"0.0.0.0/0",
					"::/0",
					5,
					"nonsense",
					"fd7a:115c:a1e0:b1a::/64",
					"192.168.1.20/32",
					"192.168.1.32/29",
					"192.168.1.1/24",
				],
			}),
		).toEqual({
			known: true,
			managed: ["192.168.1.20/32", "192.168.1.32/29"],
			other: [
				"fd00::/64",
				"5",
				"nonsense",
				"fd7a:115c:a1e0:b1a::/64",
				"192.168.1.1/24",
			],
			exitNode: true,
		});
	});

	test("parseAdvertiseRoutes: an exit node alone leaves the managed list and the other entries empty", () => {
		expect(
			parseAdvertiseRoutes({ AdvertiseRoutes: ["::/0", "0.0.0.0/0"] }),
		).toEqual({ known: true, managed: [], other: [], exitNode: true });
		expect(parseAdvertiseRoutes({ AdvertiseRoutes: ["::/0"] }).exitNode).toBe(
			true,
		);
	});

	test("parseAdvertiseRoutes: IPv4 networks beyond the 50 and other entries beyond the cap are not silently gone", () => {
		const many = Array.from(
			{ length: 52 },
			(_, i) => `10.${Math.floor(i / 250)}.${i % 250}.0/24`,
		);
		const read = parseAdvertiseRoutes({ AdvertiseRoutes: many });
		expect(read.managed).toHaveLength(50);
		expect(read.other).toEqual(many.slice(50));
		const junk = parseAdvertiseRoutes({
			AdvertiseRoutes: Array.from({ length: 80 }, (_, i) => `x${i}`),
		});
		expect(junk.other).toHaveLength(50);
		expect(
			parseAdvertiseRoutes({ AdvertiseRoutes: ["x".repeat(500), "a\u0007b"] })
				.other,
		).toEqual(["x".repeat(100), "a b"]);
	});

	test("a status with the new fields is valid; the list of other entries holds at most 50 of at most 100 characters", () => {
		expect(
			TailscaleStatus.safeParse({
				...running,
				advertisedKnown: true,
				advertisedOther: ["fd00::/64"],
				advertisedExitNode: true,
			}).success,
		).toBe(true);
		expect(
			TailscaleStatus.safeParse({
				...running,
				advertisedOther: Array(51).fill("x"),
			}).success,
		).toBe(false);
		expect(
			TailscaleStatus.safeParse({
				...running,
				advertisedOther: ["x".repeat(101)],
			}).success,
		).toBe(false);
	});

	test("parseTailscaleStatus reads the approved routes of Self (PrimaryRoutes) as advertised", () => {
		const status = parseTailscaleStatus(
			JSON.stringify({
				BackendState: "Running",
				Self: {
					TailscaleIPs: ["100.64.0.7"],
					DNSName: "neo.example-tailnet.ts.net.",
					PrimaryRoutes: ["192.168.1.20/32", "fd00::/64", 5],
				},
			}),
		);
		expect(status.advertised).toEqual([
			{ cidr: "192.168.1.20/32", approved: true, problem: null },
		]);
		expect(status.lanCidr).toBeNull();
		expect(TailscaleStatus.safeParse(status).success).toBe(true);
	});

	test("a stopped daemon, and an answer without routes, advertise nothing", () => {
		expect(
			parseTailscaleStatus(
				JSON.stringify({
					BackendState: "Stopped",
					Self: { PrimaryRoutes: ["192.168.1.20/32"] },
				}),
			).advertised,
		).toEqual([]);
		expect(
			parseTailscaleStatus(JSON.stringify({ BackendState: "Running" }))
				.advertised,
		).toEqual([]);
	});

	test("the schema holds at most 50 advertised routes, and a lanCidr only as a network", () => {
		const route = { cidr: "192.168.1.20/32", approved: true, problem: null };
		expect(
			TailscaleStatus.safeParse({
				...running,
				advertised: Array(51).fill(route),
			}).success,
		).toBe(false);
		expect(
			TailscaleStatus.safeParse({ ...running, lanCidr: "x" }).success,
		).toBe(false);
		expect(
			TailscaleStatus.safeParse({ ...running, lanCidr: "192.168.1.0/24" })
				.success,
		).toBe(true);
	});

	test("TailscaleSetRoutesInput takes at most 20 strings of at most 43 characters, and the list the client saw (previous, at most 50)", () => {
		expect(
			TailscaleSetRoutesInput.safeParse({ routes: [], previous: [] }).success,
		).toBe(true);
		expect(
			TailscaleSetRoutesInput.safeParse({
				routes: Array(21).fill("10.0.0.1"),
				previous: [],
			}).success,
		).toBe(false);
		expect(
			TailscaleSetRoutesInput.safeParse({
				routes: ["x".repeat(44)],
				previous: [],
			}).success,
		).toBe(false);
		expect(TailscaleSetRoutesInput.safeParse({ routes: [] }).success).toBe(
			false,
		);
		expect(
			TailscaleSetRoutesInput.safeParse({
				routes: [],
				previous: Array(51).fill("10.0.0.1/32"),
			}).success,
		).toBe(false);
	});
});
