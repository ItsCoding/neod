import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import { networkInterfaces } from "node:os";

// The address filter of the image download (2b.2): the server fetches a URL the owner typed, so it must not be made
// into a way to reach what only the host can reach (its own services, the cloud metadata address, the LAN).

/** Refused in every case: this host, link-local (cloud metadata), multicast, broadcast, reserved, unspecified. */
const ALWAYS = new BlockList();
for (const [net, prefix] of [
	["0.0.0.0", 8],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["224.0.0.0", 4],
	["240.0.0.0", 4], // reserved, and the broadcast address 255.255.255.255
] as const)
	ALWAYS.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
	["::", 128],
	["::1", 128],
	["fe80::", 10],
	["fec0::", 10], // site-local, deprecated
	["ff00::", 8],
] as const)
	ALWAYS.addSubnet(net, prefix, "ipv6");

/** Refused unless the owner allows a LAN address: private, shared (CGNAT / Tailscale) and unique-local ranges. */
const LAN = new BlockList();
for (const [net, prefix] of [
	["10.0.0.0", 8],
	["172.16.0.0", 12],
	["192.168.0.0", 16],
	["100.64.0.0", 10],
] as const)
	LAN.addSubnet(net, prefix, "ipv4");
LAN.addSubnet("fc00::", 7, "ipv6");

/** Dotted decimal without leading zeros ("010.0.0.1" is read as octal by some libraries: refuse the doubt). */
function parseV4(text: string): number[] | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
	if (!m) return null;
	const parts: number[] = [];
	for (const part of m.slice(1)) {
		if (part.length > 1 && part.startsWith("0")) return null;
		const n = Number(part);
		if (n > 255) return null;
		parts.push(n);
	}
	return parts;
}

/** 16 bytes of an IPv6 text (also with a dotted IPv4 tail), or null. No zone ids. */
function parseV6(text: string): number[] | null {
	if (!/^[0-9a-fA-F:.]+$/.test(text) || !text.includes(":")) return null;
	let head = text;
	const tailAt = text.lastIndexOf(":");
	const tail = text.slice(tailAt + 1);
	if (tail.includes(".")) {
		const v4 = parseV4(tail);
		if (!v4) return null;
		const hex = (a: number, b: number) =>
			((a << 8) | b).toString(16).padStart(4, "0");
		head = `${text.slice(0, tailAt + 1)}${hex(v4[0] ?? 0, v4[1] ?? 0)}:${hex(v4[2] ?? 0, v4[3] ?? 0)}`;
	}
	const halves = head.split("::");
	if (halves.length > 2) return null;
	const groups = (part: string): string[] | null => {
		if (part === "") return [];
		const list = part.split(":");
		return list.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g)) ? list : null;
	};
	const left = groups(halves[0] ?? "");
	const right = halves.length === 2 ? groups(halves[1] ?? "") : [];
	if (!left || !right) return null;
	const missing = 8 - left.length - right.length;
	if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
	const all = [
		...left,
		...Array(halves.length === 2 ? missing : 0).fill("0"),
		...right,
	];
	const bytes: number[] = [];
	for (const g of all) {
		const n = Number.parseInt(g, 16);
		bytes.push(n >> 8, n & 0xff);
	}
	return bytes;
}

const canonicalV6 = (bytes: number[]): string => {
	const groups: string[] = [];
	for (let i = 0; i < 16; i += 2)
		groups.push((((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0)).toString(16));
	return groups.join(":");
};

/** The IPv4 address an IPv6 one stands for (mapped `::ffff:a.b.c.d`, compatible `::a.b.c.d`), if any. */
function mappedV4(b: number[]): number[] | null {
	const zero = (from: number, to: number) =>
		b.slice(from, to).every((x) => x === 0);
	if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return b.slice(12, 16);
	if (zero(0, 12)) return b.slice(12, 16); // also :: and ::1, which land in 0.0.0.0/8
	return null;
}

/** Like `mappedV4`, plus the IPv4 address a NAT64 or 6to4 prefix carries. */
function embeddedV4(b: number[]): number[] | null {
	const zero = (from: number, to: number) =>
		b.slice(from, to).every((x) => x === 0);
	const mapped = mappedV4(b);
	if (mapped) return mapped;
	if (
		b[0] === 0 &&
		b[1] === 0x64 &&
		b[2] === 0xff &&
		b[3] === 0x9b &&
		zero(4, 12)
	)
		return b.slice(12, 16); // 64:ff9b::/96 (NAT64)
	if (b[0] === 0x20 && b[1] === 0x02) return b.slice(2, 6); // 2002::/16 (6to4)
	return null;
}

/** The host's own addresses, as the v4 / v6 forms the filter compares. */
export function ownAddresses(): string[] {
	const found: string[] = [];
	for (const list of Object.values(networkInterfaces()))
		for (const entry of list ?? [])
			found.push(entry.address.split("%")[0] ?? "");
	return found;
}

function keyOf(ip: string): string | null {
	const v4 = parseV4(ip);
	if (v4) return v4.join(".");
	const v6 = parseV6(ip);
	if (!v6) return null;
	const inner = mappedV4(v6);
	return inner ? inner.join(".") : canonicalV6(v6);
}

/**
 * Whether the download may connect to `ip` (a literal address; a name is never safe). Loopback, `0.0.0.0/8`,
 * link-local, multicast, broadcast, reserved and unspecified addresses, their IPv4-in-IPv6 forms, and the host's own
 * addresses are refused always; the private ranges only unless `allowLan`.
 */
export function isSafeAddress(
	ip: string,
	allowLan: boolean,
	own: string[] = ownAddresses(),
): boolean {
	if (typeof ip !== "string") return false;
	const v4 = parseV4(ip);
	const v6 = v4 ? null : parseV6(ip);
	if (!v4 && !v6) return false;
	// Every form is judged as the IPv4 address inside it when there is one.
	const inner = v6 ? embeddedV4(v6) : v4;
	if (inner) {
		const text = inner.join(".");
		if (!isIPv4(text)) return false;
		if (ALWAYS.check(text, "ipv4")) return false;
		const mine = own.map(keyOf);
		if (mine.includes(text)) return false;
		return allowLan || !LAN.check(text, "ipv4");
	}
	const text = canonicalV6(v6 as number[]);
	if (!isIPv6(text)) return false;
	if (ALWAYS.check(text, "ipv6")) return false;
	if (own.map(keyOf).includes(text)) return false;
	return allowLan || !LAN.check(text, "ipv6");
}

type Answer = { address: string; family: number };
type LookupCallback = (
	error: Error | null,
	address?: string | Answer[],
	family?: number,
) => void;
type LookupOptions = { all?: boolean; family?: number; hints?: number };

export type SafeLookup = (
	hostname: string,
	options: LookupOptions | number | LookupCallback,
	callback?: LookupCallback,
) => void;

export interface SafeLookupDeps {
	/** The resolver (a seam for tests); default `dns.lookup` asked for every address. */
	resolve?: (
		hostname: string,
		options: LookupOptions,
		callback: (error: Error | null, answers?: Answer[]) => void,
	) => void;
	/** The host's own addresses (a seam for tests). */
	own?: string[];
	/** Replaces the whole judgement of one address (a seam for tests). */
	isSafe?: (ip: string) => boolean;
}

/**
 * A `dns.lookup`-compatible function for the `lookup` option of `http(s).request`: the answer is judged when the
 * connection is made, every time, so a name that answered a public address earlier and a private one now (DNS
 * rebinding) is refused. When any of several answers is unsafe, the host is refused.
 */
export function safeLookup(
	allowLan: boolean,
	deps: SafeLookupDeps = {},
): SafeLookup {
	const resolve =
		deps.resolve ??
		((hostname, options, callback) =>
			dnsLookup(hostname, { ...options, all: true }, (error, answers) =>
				callback(error, answers as Answer[] | undefined),
			));
	return (hostname, options, callback) => {
		let cb = callback;
		let opts: LookupOptions = {};
		if (typeof options === "function") cb = options;
		else if (typeof options === "number") opts = { family: options };
		else opts = options;
		const done = cb as LookupCallback;
		resolve(hostname, opts, (error, answers) => {
			if (error) return done(error);
			if (!answers || answers.length === 0)
				return done(new Error(`${hostname} has no address`));
			for (const { address } of answers) {
				const ok = deps.isSafe
					? deps.isSafe(address)
					: isSafeAddress(address, allowLan, deps.own);
				if (!ok)
					return done(
						new Error(
							`The address of ${hostname} is not allowed for a download`,
						),
					);
			}
			if (opts.all) return done(null, answers);
			const first = answers[0] as Answer;
			return done(null, first.address, first.family);
		});
	};
}
