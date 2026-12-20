import { resolve4 as dnsResolve4 } from "node:dns/promises";
import { isStrictIpv4, NeoError, type TargetValue } from "@neo/shared";
import {
	type AttachedNet,
	inCidrRange,
	METADATA_ADDRESSES,
} from "../desktop/app-target.js";

// A probe makes neo dial an address the owner typed, so it follows the rules of the desktop's custom-app upstreams
// (desktop/app-target.ts) where they fit: no cloud metadata address, nothing of this host, nothing of the networks neo owns
// (Docker, libvirt). Unlike a custom app, a probe may reach the internet (that is what it is for) and any LAN address (the
// router and the NAS are LAN devices), so a public address is allowed. Names are resolved by neo on every probe, every answer
// is checked, and the probe dials the checked address itself: a name that changes its answer cannot move a probe.

export interface ProbeNetContext {
	/** Every IPv4 address of this host's interfaces. */
	ownAddresses: () => readonly string[];
	/** The networks this host is attached to: LAN, Docker, libvirt. */
	attached: () => readonly AttachedNet[];
}

const refuse = (why: string) => new NeoError("INVALID", why);

const firstOctet = (ip: string) => Number(ip.split(".")[0]);

/** Throws a NeoError INVALID (plain words, the editor shows it) unless a probe may dial this IPv4 literal. */
export function checkProbeAddress(ip: string, ctx: ProbeNetContext): void {
	if (!isStrictIpv4(ip)) throw refuse("That is not an IPv4 address");
	if (METADATA_ADDRESSES.includes(ip))
		throw refuse("That is a cloud metadata address");
	const a = firstOctet(ip);
	if (a === 0) throw refuse("That address cannot be reached");
	if (a === 127) throw refuse("That is this host itself (loopback)");
	if (ip.startsWith("169.254.")) throw refuse("That is a link-local address");
	if (a >= 224) throw refuse("That is a multicast or reserved address");
	if (ctx.ownAddresses().includes(ip))
		throw refuse("That address belongs to this host");
	for (const net of ctx.attached()) {
		if (!inCidrRange(ip, net.cidr)) continue;
		if (net.kind === "docker")
			throw refuse("That is a Docker network on this host");
		if (net.kind === "libvirt")
			throw refuse("That is a virtual machine network on this host");
	}
}

/** The names that always mean this host, whatever the resolver says. */
const isLocalName = (name: string) =>
	name === "localhost" ||
	name.endsWith(".localhost") ||
	name === "localhost.localdomain";

export interface ResolveDeps {
	resolve4?: (name: string) => Promise<string[]>;
}

/**
 * The addresses a host (IPv4 literal or name) stands for, every one of them checked. A name that resolves to a forbidden
 * address is refused as a whole (a mixed answer is a way around the check).
 */
export async function resolveProbeHost(
	host: string,
	ctx: ProbeNetContext,
	deps: ResolveDeps = {},
): Promise<string[]> {
	if (isStrictIpv4(host)) {
		checkProbeAddress(host, ctx);
		return [host];
	}
	if (isLocalName(host)) throw refuse("That name means this host itself");
	const resolve = deps.resolve4 ?? dnsResolve4;
	let answers: string[];
	try {
		answers = await resolve(host);
	} catch {
		throw new NeoError("UNAVAILABLE", "That name does not resolve");
	}
	if (answers.length === 0)
		throw new NeoError("UNAVAILABLE", "That name does not resolve");
	for (const ip of answers) checkProbeAddress(ip, ctx);
	return [...answers].sort();
}

/** The host name of an https target's URL (lower case), or null when it cannot be read. */
export function urlHost(url: string): string | null {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return null;
	}
}

/**
 * Save-time check of an edited target. A literal that no probe may dial is refused at once. A name is looked up once: when it
 * resolves to a forbidden address it is refused; when it does not resolve now it is accepted (the monitor may be set up while
 * offline) and checked again on every probe.
 */
export async function checkTargetForSave(
	value: TargetValue,
	ctx: ProbeNetContext,
	deps: ResolveDeps = {},
): Promise<void> {
	const hosts: string[] = [];
	if (value.kind === "https" && value.url) {
		const host = urlHost(value.url);
		if (host) hosts.push(host);
	} else if (value.host) hosts.push(value.host);
	for (const host of hosts) {
		try {
			await resolveProbeHost(host, ctx, deps);
		} catch (error) {
			if (error instanceof NeoError && error.code === "UNAVAILABLE") continue;
			throw error;
		}
	}
}
