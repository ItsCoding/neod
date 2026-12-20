import { describe, expect, test } from "vitest";
import { defaultRoute } from "./route.js";

const HEAD =
	"Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT";

describe("defaultRoute", () => {
	test("the little-endian gateway as dotted IPv4, from the default route with the lowest metric", () => {
		const text = [
			HEAD,
			"wlan0\t00000000\t0102A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0",
			"br0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
			"br0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0",
		].join("\n");
		expect(defaultRoute(text)).toEqual({
			iface: "br0",
			gateway: "192.168.1.1",
		});
	});

	test("a route that is down, has no gateway or is not the default is skipped", () => {
		const text = [
			HEAD,
			"tun0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0",
			"eth1\t00000000\t0102A8C0\t0002\t0\t0\t10\t00000000\t0\t0\t0",
			"eth2\t0000A8C0\t0102A8C0\t0003\t0\t0\t10\t00FFFFFF\t0\t0\t0",
			"eth3\t00000000\tzz\t0003\t0\t0\t10\t00000000\t0\t0\t0",
		].join("\n");
		expect(defaultRoute(text)).toBeNull();
	});

	test("no routes", () => {
		expect(defaultRoute("")).toBeNull();
		expect(defaultRoute(HEAD)).toBeNull();
	});

	test("addresses with a high first octet", () => {
		expect(
			defaultRoute(
				[
					HEAD,
					"eth0\t00000000\t010110AC\t0003\t0\t0\t1\t00000000\t0\t0\t0",
				].join("\n"),
			),
		).toEqual({ iface: "eth0", gateway: "172.16.1.1" });
	});
});
