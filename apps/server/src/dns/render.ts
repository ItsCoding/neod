import { isIP, isIPv4 } from "node:net";
import type { DnsMode } from "@neo/shared";
import {
	BaseDomain,
	GatewayLabel,
	isForwardable,
	PANEL_LABEL,
} from "@neo/shared";

// The only producer of a dnsmasq configuration (S5). One value per line, every value checked before it is written, so a
// name or an address can never add a line (newline), a comment (`#`), a second value (`,`) or a second domain (`/`).

export interface DnsmasqInput {
	mode: DnsMode;
	/** The one address the instance listens on (IPv4). */
	listen: string;
	/** `<sub>.<base>`. */
	zone: string;
	/** What every name of the zone answers (IPv4). */
	answer: string;
	/** LAN mode only: where other names are forwarded (1-4 addresses). */
	upstreams?: string[];
}

/** The account the unit runs as. dnsmasq drops to it itself when started as root and needs it named when it is not. */
export const DNS_USER = "neo-dns";

function checkZone(zone: string): void {
	const parts = zone.split(".");
	const [sub, ...base] = parts;
	if (
		parts.length < 3 ||
		!GatewayLabel.safeParse(sub).success ||
		!BaseDomain.safeParse(base.join(".")).success
	)
		throw new Error("dns: the zone is not <sub>.<base>");
}

const checkIpv4 = (value: string, what: string): void => {
	if (!isIPv4(value) || value.split(".").some((p) => /^0\d/.test(p)))
		throw new Error(`dns: ${what} is not an IPv4 address`);
};

/** Renders the configuration of one instance. Throws on any value that is not exactly what it should be. */
export function renderDnsmasqConf(input: DnsmasqInput): string {
	const { mode, listen, zone, answer, upstreams = [] } = input;
	checkZone(zone);
	checkIpv4(listen, "the listen address");
	checkIpv4(answer, "the answer");
	const common = [
		"# Written by neo. Do not edit: neo rewrites this file.",
		`user=${DNS_USER}`,
		`group=${DNS_USER}`,
		"port=53",
		"bind-dynamic",
		`listen-address=${listen}`,
		"except-interface=lo",
		"no-hosts",
		"no-poll",
		"log-facility=-",
		`local=/${zone}/`,
		`address=/${zone}/${answer}`,
	];
	if (mode === "tailscale") {
		if (upstreams.length > 0)
			throw new Error("dns: the Tailscale instance has no upstream");
		// No resolv.conf and no server= line: a name outside the zone has nowhere to go and is refused.
		return `${[...common, "no-resolv"].join("\n")}\n`;
	}
	if (upstreams.length < 1 || upstreams.length > 4)
		throw new Error("dns: the LAN instance needs 1 to 4 upstream resolvers");
	for (const upstream of upstreams) {
		if (isIP(upstream) === 0 || upstream.length > 45 || upstream.includes("%"))
			throw new Error("dns: an upstream is not an IP address");
		// Loopback, unspecified, multicast and link-local addresses are never a resolver for the LAN, and the instance's
		// own addresses would send every query back to it (a loop; dns-loop-detect is only the runtime guard).
		if (!isForwardable(upstream) || upstream === listen || upstream === answer)
			throw new Error("dns: an upstream is not a usable resolver address");
	}
	if (new Set(upstreams).size !== upstreams.length)
		throw new Error("dns: an upstream is listed twice");
	return `${[
		...common,
		"no-resolv",
		...upstreams.map((u) => `server=${u}`),
		"domain-needed",
		"bogus-priv",
		"stop-dns-rebind",
		`rebind-domain-ok=/${zone}/`,
		"dns-loop-detect",
		"cache-size=1000",
	].join("\n")}\n`;
}

/**
 * The configuration of a locked-mode instance (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 3): while the state
 * volume is closed neo's own DNS is down, so the lock page's name (`neo.<zone>`) would not resolve and the owner would click
 * through a name-mismatch warning. This instance answers exactly that one name (`host-record`, not `address=/.../`, which would
 * also answer every subdomain) and nothing else of the zone: every other query goes where the real instance sends it (the same
 * `server=` lines, stop-dns-rebind and loop detection) and is never answered by this instance itself. Its one `local=` line is for
 * the panel's name only (not the zone, which it never declares authoritative). The Tailscale instance has no upstream (as the real one): other names are refused.
 * The panel name is already public in the unlock certificate; the file lives on the readable root (/etc/neo/unlock-dns).
 */
export function renderLockedDnsmasqConf(input: DnsmasqInput): string {
	const { mode, listen, zone, answer, upstreams = [] } = input;
	checkZone(zone);
	checkIpv4(listen, "the listen address");
	checkIpv4(answer, "the answer");
	const common = [
		"# Written by neo for the locked state: it answers the name of the lock page only. Do not edit: neo rewrites this file.",
		`user=${DNS_USER}`,
		`group=${DNS_USER}`,
		"port=53",
		"bind-dynamic",
		`listen-address=${listen}`,
		"except-interface=lo",
		"no-hosts",
		"no-poll",
		"log-facility=-",
		`host-record=${PANEL_LABEL}.${zone},${answer}`,
		// The panel's name is answered here, all of it: AAAA, HTTPS and MX queries for it get an empty answer (NODATA) and are not
		// forwarded (an upstream HTTPS record with ECH would break the page's TLS). Only this name, not the zone.
		`local=/${PANEL_LABEL}.${zone}/`,
		"no-resolv",
	];
	if (mode === "tailscale") {
		if (upstreams.length > 0)
			throw new Error("dns: the Tailscale instance has no upstream");
		return `${common.join("\n")}\n`;
	}
	// The same upstream rules as the real LAN instance: render that one first, it throws on anything unusable.
	renderDnsmasqConf(input);
	return `${[
		...common,
		...upstreams.map((u) => `server=${u}`),
		"domain-needed",
		"bogus-priv",
		"stop-dns-rebind",
		`rebind-domain-ok=/${zone}/`,
		"dns-loop-detect",
		"cache-size=1000",
	].join("\n")}\n`;
}
