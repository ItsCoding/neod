import type { LanDevice, LanTopology } from "@neo/shared";

export const device = (
	over: Partial<LanDevice> & { mac: string },
): LanDevice => ({
	name: null,
	autoName: null,
	autoSource: null,
	displayName: over.name ?? over.mac,
	maker: null,
	kind: null,
	note: null,
	pinned: false,
	manual: false,
	known: true,
	isNew: false,
	privateMac: false,
	online: true,
	firstSeen: 1_000,
	lastSeen: 2_000,
	ipv4: null,
	ipv6: [],
	vm: null,
	isGateway: false,
	graphX: null,
	graphY: null,
	...over,
});

/** `n` online LAN devices named `Device 01`... */
export const devices = (n: number): LanDevice[] =>
	Array.from({ length: n }, (_, i) => {
		const k = String(i + 1).padStart(2, "0");
		return device({
			mac: `aa:bb:cc:00:00:${k}`,
			displayName: `Device ${k}`,
			ipv4: `192.168.1.${100 + i}`,
		});
	});

export const EMPTY: LanTopology = {
	lan: {
		iface: "br0",
		address: "192.168.1.10",
		prefix: 24,
		sweep: "on",
		refusal: null,
	},
	gateway: null,
	neo: { name: "neo-host", ip: "192.168.1.10", mac: "02:00:00:00:00:10" },
	devices: [],
	inside: { bridgedVms: [], natVms: [], docker: [] },
	tailnet: [],
};

export const topology = (over: Partial<LanTopology> = {}): LanTopology => ({
	...EMPTY,
	...over,
});

/** A small home: a router, two LAN devices (one asleep), a VM, a Docker network that cannot reach the LAN, one Tailscale peer. */
export const HOME: LanTopology = topology({
	gateway: { ip: "192.168.1.1", mac: "aa:aa:aa:00:00:01" },
	devices: [
		device({
			mac: "aa:aa:aa:00:00:01",
			displayName: "Gateway",
			isGateway: true,
			ipv4: "192.168.1.1",
		}),
		device({
			mac: "aa:bb:cc:00:00:01",
			displayName: "Laptop",
			ipv4: "192.168.1.21",
		}),
		device({
			mac: "00:11:22:00:00:01",
			displayName: "Gaming PC",
			online: false,
			pinned: true,
			ipv4: "192.168.1.31",
		}),
	],
	inside: {
		bridgedVms: [
			{
				name: "web",
				title: "Web server",
				mac: "52:54:00:00:00:01",
				ip: "192.168.1.50",
				running: true,
			},
		],
		natVms: [],
		docker: [
			{ network: "media", stack: "media", containers: 3, lanBlocked: true },
		],
	},
	tailnet: [{ name: "phone", ips: ["100.64.0.2"] }],
});
