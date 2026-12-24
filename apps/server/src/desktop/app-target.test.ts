import type { NetworkRecord } from "@neo/host";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	type AppTargetContext,
	AppTargets,
	type AttachedNet,
	checkAppTarget,
	disabledAppAttention,
	kindOfInterface,
	METADATA_ADDRESSES,
	parseAppUrl,
} from "./app-target.js";

// The host of these tests: LAN 192.168.1.20/24 on br0, Tailscale, Docker's bridge, neo-proxy and neo-lan, a user network
// and libvirt's NAT network.
const OWN = [
	"192.168.1.20",
	"100.64.0.7",
	"172.17.0.1",
	"172.30.0.1",
	"172.29.0.1",
	"192.168.122.1",
];
const NETS: AttachedNet[] = [
	{ cidr: "192.168.1.20/24", kind: "lan", name: "br0" },
	{ cidr: "172.17.0.0/16", kind: "docker", name: "docker0" },
	{ cidr: "172.30.0.0/16", kind: "docker", name: "neo-proxy" },
	{ cidr: "172.29.0.0/16", kind: "docker", name: "neo-lan" },
	{ cidr: "172.20.5.0/24", kind: "docker", name: "br-abc" },
	{ cidr: "192.168.122.0/24", kind: "libvirt", name: "virbr0" },
];
const ctx: AppTargetContext = { ownAddresses: () => OWN, attached: () => NETS };

const refusal = (ip: string): string | null => {
	try {
		checkAppTarget(ip, ctx);
		return null;
	} catch (error) {
		expect(error).toBeInstanceOf(NeoError);
		expect((error as NeoError).code).toBe("INVALID");
		return (error as NeoError).message;
	}
};

describe("checkAppTarget: what is allowed", () => {
	test.each([
		"192.168.1.50",
		"192.168.1.1",
		"192.168.1.254",
		"192.168.2.7",
		"192.168.0.1",
		"192.168.255.254",
		"10.0.0.1",
		"10.1.2.3",
		"10.255.255.254",
		"172.16.0.5",
		"172.31.255.254",
		"172.19.0.9",
		"172.28.1.1",
		"172.21.0.4",
		"172.31.0.1",
	])("%s (a device in a private range)", (ip) => {
		expect(refusal(ip)).toBeNull();
	});
});

describe("checkAppTarget: every other range is refused", () => {
	test.each([
		["127.0.0.1", /home network/],
		["127.255.255.254", /home network/],
		["0.0.0.0", /home network/],
		["0.1.2.3", /home network/],
		["169.254.169.254", /metadata/],
		["169.254.170.2", /metadata/],
		["169.254.0.1", /home network/],
		["169.254.255.255", /home network/],
		["100.64.0.1", /home network/],
		["100.100.100.200", /metadata/],
		["100.127.255.254", /home network/],
		["192.0.0.192", /metadata/],
		["192.0.0.1", /home network/],
		["198.18.0.1", /home network/],
		["198.19.255.254", /home network/],
		["192.0.2.1", /home network/],
		["198.51.100.1", /home network/],
		["203.0.113.1", /home network/],
		["224.0.0.1", /home network/],
		["239.255.255.250", /home network/],
		["240.0.0.1", /home network/],
		["255.255.255.255", /home network/],
		["8.8.8.8", /home network/],
		["1.1.1.1", /home network/],
		["93.184.216.34", /home network/],
		["172.15.255.255", /home network/],
		["172.32.0.1", /home network/],
		["192.167.1.1", /home network/],
		["192.169.1.1", /home network/],
		["11.0.0.1", /home network/],
		["9.255.255.255", /home network/],
		["168.63.129.16", /metadata/],
	])("%s", (ip, why) => {
		expect(refusal(ip)).toMatch(why);
	});

	test("not an IPv4 literal: names, IPv6, shorthand, octal-looking and out-of-range octets", () => {
		for (const bad of [
			"",
			"localhost",
			"nas.local",
			"::1",
			"::ffff:192.168.1.50",
			"fe80::1",
			"192.168.1",
			"192.168.1.50.1",
			"192.168.01.50",
			"192.168.1.050",
			"0192.168.1.50",
			"0x7f.0.0.1",
			"2130706433",
			"192.168.1.256",
			"192.168.1.-1",
			"192.168.1.5 ",
			" 192.168.1.5",
			"192.168.1.5\n",
			"192.168.1.5/24",
			"192.168.1.5:80",
		])
			expect(refusal(bad), JSON.stringify(bad)).toBe(
				"That is not an IPv4 address",
			);
	});

	test("the metadata list is checked first and is a deny list of its own", () => {
		for (const ip of METADATA_ADDRESSES)
			expect(refusal(ip), ip).toMatch(/metadata|home network/);
		// even if the allow list were widened to everything, the list refuses: a context that attaches nothing, and a
		// metadata address that sits in a private-looking range is still refused with the metadata reason
		expect(METADATA_ADDRESSES).toEqual(
			expect.arrayContaining([
				"169.254.169.254",
				"169.254.170.2",
				"100.100.100.200",
				"192.0.0.192",
			]),
		);
		expect(refusal("169.254.169.254")).toBe("That is a cloud metadata address");
	});
});

describe("checkAppTarget: neod's own reach", () => {
	test("every address of this host is refused, whichever interface it is on", () => {
		for (const ip of OWN.filter((a) => a !== "100.64.0.7"))
			expect(refusal(ip), ip).toMatch(/belongs to this host|Docker|virtual/);
		expect(refusal("192.168.1.20")).toBe("That address belongs to this host");
	});

	test("the neo-proxy and neo-lan subnets and every other Docker network, also unused addresses", () => {
		for (const ip of [
			"172.30.1.2",
			"172.30.0.50",
			"172.30.255.254",
			"172.29.4.4",
			"172.17.0.2",
			"172.17.255.254",
			"172.20.5.9",
			"172.20.5.1",
		])
			expect(refusal(ip), ip).toBe(
				"That is a Docker network on this host: publish the stack instead",
			);
		// just outside them
		expect(refusal("172.20.6.9")).toBeNull();
		expect(refusal("172.31.0.9")).toBeNull();
	});

	test("libvirt's networks: the machine's web address is the way", () => {
		for (const ip of ["192.168.122.2", "192.168.122.50", "192.168.122.255"])
			expect(refusal(ip), ip).toMatch(/virtual machine network/);
		expect(refusal("192.168.123.5")).toBeNull();
	});

	test("the network and the broadcast address of a network the host is on", () => {
		expect(refusal("192.168.1.0")).toBe(
			"That is the network or broadcast address of a network this host is on",
		);
		expect(refusal("192.168.1.255")).toBe(
			"That is the network or broadcast address of a network this host is on",
		);
		// the neighbours are devices
		expect(refusal("192.168.1.1")).toBeNull();
		expect(refusal("192.168.1.254")).toBeNull();
		// a /23 and a /30: the edges of the right size
		const wide: AppTargetContext = {
			ownAddresses: () => [],
			attached: () => [
				{ cidr: "10.0.4.9/23", kind: "lan", name: "eth1" },
				{ cidr: "10.9.9.2/30", kind: "lan", name: "eth2" },
			],
		};
		const wideRefusal = (ip: string) => {
			try {
				checkAppTarget(ip, wide);
				return null;
			} catch {
				return "refused";
			}
		};
		expect(wideRefusal("10.0.4.0")).toBe("refused");
		expect(wideRefusal("10.0.5.255")).toBe("refused");
		expect(wideRefusal("10.0.4.255")).toBeNull();
		expect(wideRefusal("10.0.5.0")).toBeNull();
		expect(wideRefusal("10.9.9.0")).toBe("refused");
		expect(wideRefusal("10.9.9.3")).toBe("refused");
		expect(wideRefusal("10.9.9.1")).toBeNull();
	});

	test("a malformed network in the picture is ignored, never widening or narrowing the answer", () => {
		const odd: AppTargetContext = {
			ownAddresses: () => [],
			attached: () => [
				{ cidr: "nonsense", kind: "docker", name: "x" },
				{ cidr: "10.0.0.0/33", kind: "docker", name: "y" },
			],
		};
		expect(() => checkAppTarget("10.0.0.5", odd)).not.toThrow();
	});
});

describe("parseAppUrl", () => {
	test("http and https with a literal or a name, the port defaults by scheme", () => {
		expect(parseAppUrl("http://192.168.1.50:8123/path?x=1")).toEqual({
			scheme: "http",
			hostname: "192.168.1.50",
			port: 8123,
			literal: true,
		});
		expect(parseAppUrl("https://NAS.home.arpa:5001")).toEqual({
			scheme: "https",
			hostname: "nas.home.arpa",
			port: 5001,
			literal: false,
		});
		expect(parseAppUrl("http://nas.local").port).toBe(80);
		expect(parseAppUrl("https://nas.local").port).toBe(443);
		expect(parseAppUrl("http://nas.local:80").port).toBe(80);
	});

	test("the URL parser's own rewrites cannot hide a target: shorthand and encoded forms are what is checked", () => {
		// WHATWG turns these into dotted quads before anything is checked
		expect(parseAppUrl("http://127.1/").hostname).toBe("127.0.0.1");
		expect(parseAppUrl("http://0x7f.0.0.1/").hostname).toBe("127.0.0.1");
		expect(parseAppUrl("http://2130706433/").hostname).toBe("127.0.0.1");
		expect(parseAppUrl("http://017700000001/").hostname).toBe("127.0.0.1");
		expect(parseAppUrl("http://0300.0250.0.1/").hostname).toBe("192.168.0.1");
		expect(parseAppUrl("http://169.254.169.254.:80/").hostname).toBe(
			"169.254.169.254",
		);
		for (const url of [
			"http://127.1/",
			"http://0x7f.0.0.1/",
			"http://2130706433/",
			"http://017700000001/",
			"http://[::ffff:127.0.0.1]/",
		]) {
			let outcome: string;
			try {
				const p = parseAppUrl(url);
				checkAppTarget(p.hostname, ctx);
				outcome = "allowed";
			} catch {
				outcome = "refused";
			}
			expect(outcome, url).toBe("refused");
		}
	});

	test("refused: other schemes, credentials, IPv6, bad names, long input", () => {
		for (const bad of [
			"",
			"nas",
			"//192.168.1.5",
			"file:///etc/passwd",
			"javascript:alert(1)",
			"data:text/html,x",
			"ftp://192.168.1.5/",
			"ws://192.168.1.5/",
			"gopher://192.168.1.5",
			"http://user:pw@192.168.1.5/",
			"http://user@192.168.1.5/",
			"http://[::1]/",
			"http://[fe80::1]:80/",
			"http://a_b.local/",
			"http://x{env.A}.local/",
			"http://-bad.local/",
			"http://bad-.local/",
			"http://nas..local/",
			`http://${"a".repeat(64)}.local/`,
			`http://192.168.1.5/${"a".repeat(2100)}`,
			"http://999.999.999.999/",
		])
			expect(() => parseAppUrl(bad), JSON.stringify(bad)).toThrow(NeoError);
	});
});

describe("AppTargets.resolve", () => {
	const iface = (name: string, cidr: string) => ({
		name,
		address: cidr.split("/")[0] as string,
		cidr,
	});
	const targets = (
		over: {
			answers?: Record<string, string[] | Error | "hang">;
			docker?: NetworkRecord[] | Error;
			timeoutMs?: number;
		} = {},
	) =>
		new AppTargets({
			ownAddresses: () => OWN,
			interfaces: () => [
				iface("br0", "192.168.1.20/24"),
				iface("docker0", "172.17.0.1/16"),
				iface("virbr0", "192.168.122.1/24"),
				iface("tailscale0", "100.64.0.7/32"),
			],
			docker: {
				networks: async () => {
					if (over.docker instanceof Error) throw over.docker;
					return over.docker ?? [];
				},
			},
			proxySubnet: "172.30.0.0/16",
			lanSubnet: "172.29.0.0/16",
			resolve4: async (name) => {
				const answer = over.answers?.[name];
				if (answer === "hang") return new Promise<string[]>(() => undefined);
				if (answer instanceof Error) throw answer;
				return answer ?? [];
			},
			timeoutMs: over.timeoutMs ?? 50,
		});

	test("an IPv4 literal is checked and returned as is, with the port and scheme", async () => {
		expect(await targets().resolve("http://192.168.1.50:8123/x")).toEqual({
			ip: "192.168.1.50",
			port: 8123,
			scheme: "http",
			hostname: "192.168.1.50",
			resolved: null,
		});
		expect(await targets().resolve("https://10.0.0.9")).toMatchObject({
			ip: "10.0.0.9",
			port: 443,
			scheme: "https",
		});
	});

	test("a refused literal: loopback, this host's LAN address, a neo-proxy address, metadata, a public address", async () => {
		const t = targets();
		for (const url of [
			"http://127.0.0.1:8080",
			"http://localhost:8080",
			"http://192.168.1.20:8080",
			"http://192.168.1.20",
			"http://172.30.1.2",
			"http://169.254.169.254/latest/meta-data/",
			"http://8.8.8.8",
			"http://100.64.0.7:8080",
			"http://192.168.122.40",
			"http://172.17.0.2",
			"http://192.168.1.255",
		])
			await expect(t.resolve(url), url).rejects.toMatchObject({
				code: "INVALID",
			});
	});

	test("a name is resolved once; the first address in sorted order is pinned, all must pass", async () => {
		const t = targets({
			answers: {
				"nas.home.arpa": ["192.168.1.90", "192.168.1.51", "10.0.0.3"],
			},
		});
		expect(await t.resolve("https://nas.home.arpa:5001")).toEqual({
			ip: "10.0.0.3",
			port: 5001,
			scheme: "https",
			hostname: "nas.home.arpa",
			resolved: ["10.0.0.3", "192.168.1.51", "192.168.1.90"],
		});
	});

	test("a name that also resolves to a public, host, metadata or Docker address is refused whole", async () => {
		for (const bad of [
			"8.8.8.8",
			"127.0.0.1",
			"192.168.1.20",
			"169.254.169.254",
			"172.30.1.5",
			"192.168.122.9",
		])
			await expect(
				targets({
					answers: { "mixed.example": ["192.168.1.50", bad] },
				}).resolve("http://mixed.example"),
				bad,
			).rejects.toMatchObject({ code: "INVALID" });
	});

	test("no answer, an error, a timeout: refused with a reason, nothing pinned", async () => {
		await expect(
			targets({ answers: { "none.example": [] } }).resolve(
				"http://none.example",
			),
		).rejects.toThrow(/does not resolve/);
		await expect(
			targets({ answers: { "bad.example": new Error("ENOTFOUND") } }).resolve(
				"http://bad.example",
			),
		).rejects.toThrow(/does not resolve/);
		await expect(
			targets({ answers: { "slow.example": "hang" }, timeoutMs: 20 }).resolve(
				"http://slow.example",
			),
		).rejects.toThrow(/in time/);
	});

	test("Docker's networks are read on every resolution; a network that appeared since is refused", async () => {
		const net: NetworkRecord = {
			id: "n1",
			name: "mynet",
			driver: "bridge",
			internal: false,
			subnets: [{ subnet: "10.77.0.0/24", gateway: "10.77.0.1" }],
			labels: {},
			containers: [],
		};
		expect(await targets().resolve("http://10.77.0.5")).toMatchObject({
			ip: "10.77.0.5",
		});
		await expect(
			targets({ docker: [net] }).resolve("http://10.77.0.5"),
		).rejects.toThrow(/Docker network/);
	});

	test("when Docker cannot be read the last picture is kept (the check stays as strict as it was)", async () => {
		const net: NetworkRecord = {
			id: "n1",
			name: "mynet",
			driver: "bridge",
			internal: false,
			subnets: [{ subnet: "10.77.0.0/24", gateway: null }],
			labels: {},
			containers: [],
		};
		let fail = false;
		const t = new AppTargets({
			ownAddresses: () => [],
			interfaces: () => [],
			docker: {
				networks: async () => {
					if (fail) throw new Error("docker is down");
					return [net];
				},
			},
		});
		await t.refresh();
		fail = true;
		await expect(t.resolve("http://10.77.0.5")).rejects.toThrow(
			/Docker network/,
		);
		expect(await t.resolve("http://10.78.0.5")).toMatchObject({
			ip: "10.78.0.5",
		});
	});

	// the start gives up waiting for its read of the networks, so that read can fail after a later one has answered
	test("a read that fails late keeps what a newer one found", async () => {
		const net: NetworkRecord = {
			id: "n1",
			name: "mynet",
			driver: "bridge",
			internal: false,
			subnets: [{ subnet: "10.77.0.0/24", gateway: null }],
			labels: {},
			containers: [],
		};
		let asked = 0;
		let failFirst = (_error: Error) => {};
		const t = new AppTargets({
			ownAddresses: () => [],
			interfaces: () => [],
			docker: {
				networks: async () => {
					asked += 1;
					if (asked > 1) return [net];
					return new Promise<NetworkRecord[]>((_, reject) => {
						failFirst = reject;
					});
				},
			},
		});
		const first = t.refresh();
		await t.refresh();
		failFirst(new Error("docker did not finish in time"));
		await first;
		expect(() => t.check("10.77.0.5")).toThrow(/Docker network/);
	});

	test("the first check is strict before any refresh: docker0's default bridge and neod's networks are known at once", () => {
		const t = targets();
		expect(() => t.check("172.17.5.5")).toThrow(/Docker network/);
		expect(() => t.check("172.30.9.9")).toThrow(/Docker network/);
		expect(() => t.check("192.168.122.9")).toThrow(/virtual machine/);
	});
});

describe("interface kinds", () => {
	test("Docker's and libvirt's bridges are told from the LAN", () => {
		expect(kindOfInterface("docker0")).toBe("docker");
		expect(kindOfInterface("br-1a2b3c4d")).toBe("docker");
		expect(kindOfInterface("virbr0")).toBe("libvirt");
		expect(kindOfInterface("virbr1")).toBe("libvirt");
		expect(kindOfInterface("br0")).toBe("lan");
		expect(kindOfInterface("eth0")).toBe("lan");
		expect(kindOfInterface("enp3s0")).toBe("lan");
	});
});

describe("disabledAppAttention", () => {
	test("one item per app route the gateway left out, with the reason", () => {
		const item = disabledAppAttention({
			routes: () => [
				{
					id: "aaaaaaaaaaaa",
					label: "nas",
					owner: { kind: "app", id: "abcdefghijkl" },
				},
				{
					id: "bbbbbbbbbbbb",
					label: "notes",
					owner: { kind: "stack", id: "n" },
				},
			],
			disabledRoutes: () => [
				{
					routeId: "aaaaaaaaaaaa",
					reason: "That address belongs to this host",
				},
				{ routeId: "bbbbbbbbbbbb", reason: "not an app" },
				{ routeId: "cccccccccccc", reason: "gone" },
			],
		} as never);
		expect(item).toEqual([
			{
				id: "app-route-disabled:aaaaaaaaaaaa",
				level: "warn",
				title: "Custom app nas was disabled",
				detail: "That address belongs to this host",
				href: null,
			},
		]);
	});

	test("names the app by its title when the desktop_app row is known", () => {
		const gateway = {
			routes: () => [
				{
					id: "aaaaaaaaaaaa",
					label: "nas",
					owner: { kind: "app", id: "abcdefghijkl" },
				},
			],
			disabledRoutes: () => [{ routeId: "aaaaaaaaaaaa", reason: "r" }],
		} as never;
		const titles = (id: string) =>
			id === "abcdefghijkl" ? "Home NAS" : undefined;
		expect(disabledAppAttention(gateway, titles)[0]?.title).toBe(
			"Custom app Home NAS was disabled",
		);
		expect(disabledAppAttention(gateway, () => undefined)[0]?.title).toBe(
			"Custom app nas was disabled",
		);
	});
});
