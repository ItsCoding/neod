import type { NetworkInterfaceInfo } from "node:os";
import { describe, expect, test } from "vitest";
import { createMockTailscale } from "../mock/tailscale.js";
import {
	createRealAddresses,
	defaultRouteGateway,
	defaultRouteInterface,
	networkOf,
	parseResolvConf,
} from "./addresses.js";

const info = (
	address: string,
	cidr: string,
	internal = false,
): NetworkInterfaceInfo => ({
	address,
	netmask: "255.255.255.0",
	family: "IPv4",
	mac: "00:00:00:00:00:00",
	internal,
	cidr,
});

const ROUTES = [
	"Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT",
	"eth0\t00000000\t0102A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
	"wlan0\t00000000\t0102A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0",
	"eth0\t0002A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0",
].join("\n");

describe("defaultRouteInterface", () => {
	test("the default route with the lowest metric", () => {
		expect(defaultRouteInterface(ROUTES)).toBe("eth0");
	});
	test("no default route, or one that is down", () => {
		expect(defaultRouteInterface("Iface\tDestination\n")).toBeNull();
		expect(
			defaultRouteInterface(
				"Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nlo\t00000000\t0\t0001\t0\t0\t0\t00000000",
			),
		).toBeNull();
	});
});

describe("networkOf", () => {
	test.each([
		["192.168.1.5/24", "192.168.1.0/24"],
		["10.1.2.3/8", "10.0.0.0/8"],
		["172.17.0.3/16", "172.17.0.0/16"],
		["192.168.1.77/32", "192.168.1.77/32"],
		["1.2.3.4/0", "0.0.0.0/0"],
	])("%s", (cidr, network) => {
		expect(networkOf(cidr)).toBe(network);
	});
	test("rubbish gives null", () => {
		expect(networkOf("x/24")).toBeNull();
		expect(networkOf("1.2.3.4/33")).toBeNull();
		expect(networkOf("1.2.3.4")).toBeNull();
	});
});

describe("createRealAddresses", () => {
	const tailscale = createMockTailscale();

	test("br0 wins over the default route's interface", async () => {
		const a = createRealAddresses({
			tailscale,
			interfaces: () => ({
				br0: [info("192.168.1.20", "192.168.1.20/24")],
				eth0: [info("192.168.9.9", "192.168.9.9/24")],
			}),
			routes: async () => ROUTES,
		});
		expect(await a.lan()).toBe("192.168.1.20");
		expect(await a.lanCidr()).toBe("192.168.1.0/24");
	});

	test("without br0 the default route's interface is the LAN", async () => {
		const a = createRealAddresses({
			tailscale,
			interfaces: () => ({
				lo: [info("127.0.0.1", "127.0.0.1/8", true)],
				eth0: [info("172.17.0.3", "172.17.0.3/16")],
			}),
			routes: async () => ROUTES,
		});
		expect(await a.lan()).toBe("172.17.0.3");
		expect(await a.lanCidr()).toBe("172.17.0.0/16");
	});

	test("no route and no bridge is no LAN address, and an unreadable route file does not throw", async () => {
		const a = createRealAddresses({
			tailscale,
			interfaces: () => ({ eth0: [info("172.17.0.3", "172.17.0.3/16")] }),
			routes: async () => {
				throw new Error("ENOENT");
			},
		});
		expect(await a.lan()).toBeNull();
		expect(await a.lanCidr()).toBeNull();
	});

	test("the tailscale address only while the daemon runs", async () => {
		const mk = (status: object) =>
			createRealAddresses({
				tailscale: createMockTailscale({ status }),
				interfaces: () => ({}),
				routes: async () => "",
			});
		expect(await mk({}).tailscale()).toBe("100.64.0.7");
		expect(await mk({ backend: "stopped" }).tailscale()).toBeNull();
		expect(
			await mk({ backend: "needs-login", ipv4: null }).tailscale(),
		).toBeNull();
	});
});

describe("createRealAddresses localNetworks", () => {
	test("the IPv4 networks of the interfaces, without loopback, tailscale or IPv6", async () => {
		const a = createRealAddresses({
			tailscale: createMockTailscale(),
			interfaces: () => ({
				lo: [info("127.0.0.1", "127.0.0.1/8", true)],
				br0: [info("192.168.1.20", "192.168.1.20/24")],
				virbr0: [info("192.168.122.1", "192.168.122.1/24")],
				tailscale0: [info("100.64.0.7", "100.64.0.7/32")],
				eth1: [
					{
						...info("fd00::5", "fd00::5/64"),
						family: "IPv6",
						scopeid: 0,
					},
				],
			}),
			routes: async () => "",
		});
		expect(await a.localNetworks()).toEqual([
			{ name: "br0", cidr: "192.168.1.0/24" },
			{ name: "virbr0", cidr: "192.168.122.0/24" },
		]);
	});

	test("no interfaces is an empty list", async () => {
		const a = createRealAddresses({
			tailscale: createMockTailscale(),
			interfaces: () => ({}),
			routes: async () => "",
		});
		expect(await a.localNetworks()).toEqual([]);
	});
});

describe("defaultRouteGateway", () => {
	test("the gateway of the default route with the lowest metric, little-endian hex", () => {
		expect(defaultRouteGateway(ROUTES)).toBe("192.168.2.1");
	});
	test("no default route, a route without a gateway or a route that is down", () => {
		expect(defaultRouteGateway("Iface\tDestination\n")).toBeNull();
		expect(
			defaultRouteGateway(
				"Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nlo\t00000000\t00000000\t0003\t0\t0\t0\t00000000",
			),
		).toBeNull();
		expect(
			defaultRouteGateway(
				"Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\neth0\t00000000\t0102A8C0\t0001\t0\t0\t0\t00000000",
			),
		).toBeNull();
	});
});

describe("parseResolvConf", () => {
	test("nameserver lines that are IP literals, in order", () => {
		expect(
			parseResolvConf(
				"# generated\nsearch lan\nnameserver 192.168.1.1\nnameserver  fd00::1  # router\nnameserver 127.0.0.53\n",
			),
		).toEqual(["192.168.1.1", "fd00::1", "127.0.0.53"]);
	});
	test("names, zone ids and rubbish are dropped, and at most 8 are kept", () => {
		expect(
			parseResolvConf(
				"nameserver dns.example.org\nnameserver fe80::1%eth0\nnameserver 1.2.3.4 5.6.7.8\nnameserver 999.1.1.1",
			),
		).toEqual([]);
		const many = Array.from(
			{ length: 12 },
			(_, i) => `nameserver 10.0.0.${i + 1}`,
		);
		expect(parseResolvConf(many.join("\n"))).toHaveLength(8);
	});
});

describe("createRealAddresses router and resolvers", () => {
	const tailscale = createMockTailscale();
	test("read from the route table and resolv.conf, an unreadable file is empty", async () => {
		const a = createRealAddresses({
			tailscale,
			interfaces: () => ({}),
			routes: async () => ROUTES,
			resolvConf: async () => "nameserver 192.168.2.1\n",
		});
		expect(await a.router()).toBe("192.168.2.1");
		expect(await a.resolvers()).toEqual(["192.168.2.1"]);
		const broken = createRealAddresses({
			tailscale,
			interfaces: () => ({}),
			routes: async () => {
				throw new Error("ENOENT");
			},
			resolvConf: async () => {
				throw new Error("ENOENT");
			},
		});
		expect(await broken.router()).toBeNull();
		expect(await broken.resolvers()).toEqual([]);
	});
});
