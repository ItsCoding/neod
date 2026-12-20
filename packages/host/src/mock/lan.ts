import type { LanDriver, LanInterface } from "../lan.js";

/** One datagram the mock was asked to send. */
export interface MockSentDatagram {
	at: number;
	from: string;
	to: string;
	port: number;
	payload: Uint8Array;
	broadcast: boolean;
}

export interface MockLanOptions {
	/** Wall clock in ms (default `Date.now`). */
	clock?: () => number;
	/** How long a woken device takes to answer ARP (default 3000). */
	wakeAfterMs?: number;
}

export interface MockLan extends LanDriver {
	/** Every datagram sent so far, in order. */
	sent(): MockSentDatagram[];
	/** Put a device of the scripted LAN to sleep or wake it at once. */
	setAwake(mac: string, awake: boolean): void;
}

interface MockHost {
	ip: string;
	mac: string;
	awake: boolean;
	/** The name the host answers a unicast mDNS reverse query with. */
	mdns?: string;
	/** The name the host answers a NetBIOS node status query with. */
	netbios?: string;
	/** Set by a magic packet: the time the host starts answering ARP. */
	wakesAt?: number;
}

export const MOCK_LAN = {
	iface: "br0",
	address: "192.168.1.10",
	prefix: 24,
	mac: "a4:bb:6d:00:00:18",
	gateway: "192.168.1.1",
	broadcast: "192.168.1.255",
	/** The sleeping PC of the scenario: Wake-on-LAN brings it up. */
	pcMac: "00:11:22:00:00:01",
	pcIp: "192.168.1.31",
} as const;

const ZERO_MAC = "00:00:00:00:00:00";

function scriptedHosts(): MockHost[] {
	return [
		{ ip: "192.168.1.1", mac: "f0:9f:c2:00:00:1a", awake: true },
		{
			ip: "192.168.1.248",
			mac: "00:11:32:00:00:03",
			awake: true,
			netbios: "NAS",
		},
		{
			ip: "192.168.1.20",
			mac: "3c:22:fb:00:00:13",
			awake: true,
			mdns: "macbook.local",
		},
		{ ip: "192.168.1.60", mac: "a8:23:fe:00:00:19", awake: true },
		// A phone with a private (locally administered) address.
		{ ip: "192.168.1.70", mac: "da:a1:19:00:00:70", awake: true },
		{
			ip: MOCK_LAN.pcIp,
			mac: MOCK_LAN.pcMac,
			awake: false,
			netbios: "GAMING-PC",
		},
	];
}

/** 6 x 0xFF then the MAC 16 times: the MAC it wakes, or null when the bytes are not a magic packet. */
export function magicTarget(payload: Uint8Array): string | null {
	if (payload.length !== 102) return null;
	for (let i = 0; i < 6; i++) if (payload[i] !== 0xff) return null;
	for (let i = 1; i < 16; i++)
		for (let j = 0; j < 6; j++)
			if (payload[6 + i * 6 + j] !== payload[6 + j]) return null;
	return [...payload.slice(6, 12)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join(":");
}

/** The question name of a DNS query (labels from offset 12) as wire bytes including the final zero label; null when malformed. */
function questionName(query: Uint8Array): Uint8Array | null {
	let at = 12;
	while (at < query.length) {
		const len = query[at] ?? 0;
		if (len === 0) return query.slice(12, at + 1);
		if (len > 63) return null;
		at += len + 1;
	}
	return null;
}

function encodeName(name: string): Uint8Array {
	const bytes: number[] = [];
	for (const label of name.split(".")) {
		const text = new TextEncoder().encode(label);
		bytes.push(text.length, ...text);
	}
	bytes.push(0);
	return Uint8Array.from(bytes);
}

/** A unicast mDNS answer with one PTR record for the asked name. */
function mdnsAnswer(query: Uint8Array, target: string): Uint8Array | null {
	const name = questionName(query);
	if (!name) return null;
	const rdata = encodeName(target);
	return Uint8Array.from([
		query[0] ?? 0,
		query[1] ?? 0,
		0x84,
		0x00, // response, authoritative
		0,
		0, // no question
		0,
		1, // one answer
		0,
		0,
		0,
		0,
		...name,
		0,
		12, // PTR
		0x80,
		1, // IN, cache flush
		0,
		0,
		0,
		120,
		0,
		rdata.length,
		...rdata,
	]);
}

/** A NetBIOS node status answer listing one unique workstation name (suffix 0x00) and one group name. */
function netbiosAnswer(query: Uint8Array, name: string): Uint8Array {
	const pad = (n: string, suffix: number) => [
		...new TextEncoder().encode(n.padEnd(15, " ").slice(0, 15)),
		suffix,
	];
	const names = [
		...pad(name, 0x00),
		0x04,
		0x00, // flags: unique, active
		...pad("WORKGROUP", 0x00),
		0x84,
		0x00, // flags: group, active
	];
	const rdata = [2, ...names, ...new Array<number>(46).fill(0)];
	return Uint8Array.from([
		query[0] ?? 0,
		query[1] ?? 0,
		0x84,
		0x00,
		0,
		0,
		0,
		1,
		0,
		0,
		0,
		0,
		0x20,
		...new TextEncoder().encode("CKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
		0, // the encoded "*" name
		0,
		0x21, // NBSTAT
		0,
		1,
		0,
		0,
		0,
		0,
		0,
		rdata.length,
		...rdata,
	]);
}

/**
 * The scripted LAN of the mock host: 192.168.1.0/24 on `br0` with a gateway, a NAS, a Mac, a TV, a phone with a private address
 * and a sleeping gaming PC that a magic packet brings up after `wakeAfterMs`.
 */
export function createMockLan(options: MockLanOptions = {}): MockLan {
	const clock = options.clock ?? Date.now;
	const wakeAfterMs = options.wakeAfterMs ?? 3000;
	const hosts = scriptedHosts();
	const sent: MockSentDatagram[] = [];

	const isAwake = (host: MockHost) =>
		host.awake || (host.wakesAt !== undefined && clock() >= host.wakesAt);

	const iface: LanInterface = {
		name: MOCK_LAN.iface,
		address: MOCK_LAN.address,
		prefix: MOCK_LAN.prefix,
		mac: MOCK_LAN.mac,
	};

	return {
		async readArp() {
			const lines = [
				"IP address       HW type     Flags       HW address            Mask     Device",
			];
			for (const host of hosts) {
				const up = isAwake(host);
				lines.push(
					`${host.ip.padEnd(16)} 0x1         ${up ? "0x2" : "0x0"}         ${up ? host.mac : ZERO_MAC}     *        ${MOCK_LAN.iface}`,
				);
			}
			// Entries of other interfaces: a container and a VM on NAT (not the LAN).
			lines.push(
				"172.17.0.2       0x1         0x2         02:42:ac:11:00:02     *        docker0",
				"192.168.122.50   0x1         0x2         52:54:00:12:34:56     *        virbr0",
			);
			return `${lines.join("\n")}\n`;
		},
		async readRoutes() {
			return [
				"Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
				`${MOCK_LAN.iface}\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0`,
				`${MOCK_LAN.iface}\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0`,
				"docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
			].join("\n");
		},
		interfaces: () => [
			iface,
			{
				name: "docker0",
				address: "172.17.0.1",
				prefix: 16,
				mac: "02:42:fa:00:00:01",
			},
		],
		async sendUdp(o) {
			sent.push({ at: clock(), ...o, payload: Uint8Array.from(o.payload) });
			const target = magicTarget(o.payload);
			if (target === null || o.port !== 9) return;
			const host = hosts.find((h) => h.mac === target);
			if (host && !isAwake(host) && host.wakesAt === undefined)
				host.wakesAt = clock() + wakeAfterMs;
		},
		async query({ to, port, payload }) {
			const host = hosts.find((h) => h.ip === to);
			if (!host || !isAwake(host)) return null;
			if (port === 5353 && host.mdns) return mdnsAnswer(payload, host.mdns);
			if (port === 137 && host.netbios)
				return netbiosAnswer(payload, host.netbios);
			return null;
		},
		sent: () => [...sent],
		setAwake(mac, awake) {
			const host = hosts.find((h) => h.mac === mac);
			if (!host) return;
			host.awake = awake;
			host.wakesAt = undefined;
		},
	};
}
