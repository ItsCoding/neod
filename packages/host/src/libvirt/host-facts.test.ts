import { describe, expect, test } from "vitest";
import {
	parseDomCapabilities,
	parseHostCpu,
	parseProcArp,
	parseProcRoute,
} from "./host-facts.js";

const CAPS = `<capabilities><host><uuid>x</uuid><cpu><arch>x86_64</arch><model>EPYC-Milan</model><vendor>AMD</vendor><topology sockets='1' dies='1' cores='8' threads='2'/><feature name='ibpb'/><feature name='avx2'/><feature name='svm'/></cpu></host></capabilities>`;

describe("the processor of a box", () => {
	test("vendor, model and features come from the capabilities", () => {
		expect(parseHostCpu(CAPS)).toEqual({
			vendor: "AMD",
			model: "EPYC-Milan",
			features: ["ibpb", "avx2", "svm"],
		});
	});

	test("a host that says nothing gives nulls, not a guess", () => {
		expect(
			parseHostCpu(
				"<capabilities><host><cpu><arch>aarch64</arch></cpu></host></capabilities>",
			),
		).toEqual({ vendor: null, model: null, features: [] });
		expect(parseHostCpu("not xml at all")).toEqual({
			vendor: null,
			model: null,
			features: [],
		});
	});

	test("a single feature is a list of one", () => {
		expect(
			parseHostCpu(
				"<capabilities><host><cpu><model>m</model><vendor>Intel</vendor><feature name='vmx'/></cpu></host></capabilities>",
			).features,
		).toEqual(["vmx"]);
	});
});

describe("UEFI and TPM in the domain capabilities", () => {
	const OK = `<domainCapabilities><os supported='yes'><enum name='firmware'><value>efi</value></enum><loader supported='yes'><value>/usr/share/OVMF/OVMF_CODE_4M.fd</value></loader></os><cpu><mode name='custom' supported='yes'><model usable='yes' vendor='AMD'>EPYC-Milan</model><model usable='no' vendor='AMD'>EPYC-Genoa</model><model usable='yes' vendor='unknown'>qemu64</model></mode></cpu><devices><tpm supported='yes'><enum name='model'/></tpm></devices></domainCapabilities>`;

	test("both supported", () => {
		expect(parseDomCapabilities(OK)).toEqual({
			uefi: true,
			tpm: true,
			models: ["EPYC-Milan", "qemu64"],
		});
	});

	test("neither supported", () => {
		expect(
			parseDomCapabilities(
				"<domainCapabilities><os supported='yes'><loader supported='no'/></os><devices><tpm supported='no'/></devices></domainCapabilities>",
			),
		).toEqual({ uefi: false, tpm: false, models: [] });
	});
});

describe("the gateway (from /proc, nothing is spawned)", () => {
	const ROUTE =
		"Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
		"br0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n" +
		"br0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n";
	const ARP =
		"IP address       HW type     Flags       HW address            Mask     Device\n" +
		"192.168.1.1      0x1         0x2         02:00:00:00:00:01     *        br0\n" +
		"192.168.1.9      0x1         0x0         00:00:00:00:00:00     *        br0\n";

	test("the gateway is the default route's address, read from little-endian hex", () => {
		expect(parseProcRoute(ROUTE)).toBe("192.168.1.1");
	});

	test("the route with the lowest metric wins; a route without the gateway bit is not a gateway", () => {
		const two = `${ROUTE}tun0\t00000000\t0100000A\t0003\t0\t0\t50\t00000000\t0\t0\t0\n`;
		expect(parseProcRoute(two)).toBe("10.0.0.1");
		expect(
			parseProcRoute(
				"Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n" +
					"br0\t00000000\t0101A8C0\t0001\t0\t0\t100\t00000000\n",
			),
		).toBeNull();
	});

	test("no default route gives null", () => {
		expect(parseProcRoute("")).toBeNull();
		expect(parseProcRoute(ROUTE.split("\n").slice(0, 1).join("\n"))).toBeNull();
	});

	test("the hardware address is known while the gateway is in the neighbour table and resolved", () => {
		expect(parseProcArp(ARP, "192.168.1.1")).toBe("02:00:00:00:00:01");
		expect(parseProcArp(ARP, "192.168.1.9")).toBeNull();
		expect(parseProcArp(ARP, "192.168.1.77")).toBeNull();
	});
});
