import type {
	LanDevice,
	LanPresence,
	LanSettings,
	LanTopology,
} from "@neo/shared";

// Fixtures of the Network app's Devices tests.

export const NOW = Date.UTC(2026, 11, 4, 14, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export function device(over: Partial<LanDevice> = {}): LanDevice {
	return {
		mac: "aa:bb:cc:00:00:01",
		name: null,
		autoName: null,
		autoSource: null,
		displayName: "Laptop",
		maker: "Apple, Inc.",
		kind: "laptop",
		note: null,
		pinned: false,
		manual: false,
		known: true,
		isNew: false,
		privateMac: false,
		online: true,
		firstSeen: NOW - 20 * DAY,
		lastSeen: NOW - MIN,
		ipv4: "192.168.1.21",
		ipv6: [],
		vm: null,
		isGateway: false,
		graphX: null,
		graphY: null,
		...over,
	};
}

export const router = () =>
	device({
		mac: "aa:bb:cc:00:00:fe",
		displayName: "Router",
		maker: "Ubiquiti Inc",
		kind: "router",
		ipv4: "192.168.1.1",
		isGateway: true,
	});

export const gamingPc = () =>
	device({
		mac: "00:11:22:00:00:01",
		name: "Gaming PC",
		displayName: "Gaming PC",
		maker: "Micro-Star",
		kind: "computer",
		online: false,
		pinned: true,
		manual: true,
		lastSeen: NOW - 5 * HOUR,
		ipv4: "192.168.1.31",
	});

export function topology(over: Partial<LanTopology> = {}): LanTopology {
	return {
		lan: {
			iface: "br0",
			address: "192.168.1.10",
			prefix: 24,
			sweep: "on",
			refusal: null,
		},
		gateway: { ip: "192.168.1.1", mac: "aa:bb:cc:00:00:fe" },
		neo: { name: "neo-host", ip: "192.168.1.10", mac: "aa:bb:cc:00:00:10" },
		devices: [
			device({
				displayName: "Zed phone",
				mac: "aa:bb:cc:00:00:02",
				ipv4: "192.168.1.22",
				online: false,
				lastSeen: NOW - 3 * HOUR,
				kind: "phone",
			}),
			device(),
			router(),
			gamingPc(),
			device({
				mac: "02:00:00:00:00:77",
				displayName: "Unknown thing",
				maker: null,
				privateMac: true,
				known: false,
				isNew: true,
				ipv4: "192.168.1.60",
				kind: null,
			}),
		],
		inside: {
			bridgedVms: [
				{
					name: "win11",
					title: "Windows 11",
					mac: "52:54:00:aa:00:01",
					ip: "192.168.1.50",
					running: true,
				},
			],
			natVms: [
				{
					name: "lab",
					title: "Lab VM",
					mac: "52:54:00:aa:00:02",
					ip: "192.168.122.5",
					running: false,
				},
			],
			docker: [
				{
					network: "immich_default",
					stack: "immich",
					containers: 4,
					lanBlocked: true,
				},
			],
		},
		tailnet: [{ name: "neo-phone", ips: ["100.101.102.103", "fd7a::1"] }],
		...over,
	};
}

export const settings = (over: Partial<LanSettings> = {}): LanSettings => ({
	sweepMinutes: 5,
	mutePrivate: false,
	...over,
});

/** Online for the last 10 days of the window, offline before. */
export function presence(over: Partial<LanPresence> = {}): LanPresence {
	return {
		intervals: [{ from: NOW - 10 * DAY, to: null }],
		uptime: 0.5,
		...over,
	};
}
