import { randomBytes } from "node:crypto";
import {
	type GatewayNames,
	type GatewayStatus,
	panelHost,
	type VerifyCheck,
	zoneOf,
} from "@neo/shared";
import type { DnsAnswer, QueryA } from "./resolver.js";

// Verify asks DNS servers and changes nothing. The names of the zone are sent to exactly these resolvers: the instance
// under test, the tailnet's resolver (Tailscale mode), the router (LAN mode, a random `verify-` name only) and the one
// public resolver (the panel's name, for the leak check). The instance is also asked for a name nobody hosts, which it
// passes on to its upstreams: that name is not part of the zone.

/** Tailscale's own resolver on the host (MagicDNS), the one split DNS has to be set up in. */
export const TAILSCALE_RESOLVER = "100.100.100.100";
/** The one public resolver Verify asks about the panel's name. */
export const PUBLIC_RESOLVER = "1.1.1.1";

export interface VerifyContext {
	names: GatewayNames | null;
	query: QueryA;
	/** The instance's unit is running. */
	unitActive: boolean;
	certificate: GatewayStatus["certificate"];
	publicResolver?: string;
	tailscaleResolver?: string;
}

export interface TailscaleVerifyContext extends VerifyContext {
	tailscaleIp: string | null;
}

export interface LanVerifyContext extends VerifyContext {
	lanIp: string | null;
	routerIp: string | null;
	/** The addresses of this host (a resolver at one of them is a loop). */
	ownAddresses: string[];
	/** What the instance forwards to. */
	upstreams: string[];
	/** The public wildcard is on: the zone is also a public record for the LAN address. */
	publicWildcard: boolean;
}

class Checks {
	readonly list: VerifyCheck[] = [];
	push(
		id: string,
		label: string,
		state: VerifyCheck["state"],
		detail: string,
		fix: string | null = null,
	): void {
		this.list.push({ id, label, state, detail, fix });
	}
}

const hex = () => randomBytes(3).toString("hex");
const only = (answer: DnsAnswer, ip: string) =>
	answer.addresses.length === 1 && answer.addresses[0] === ip;
const said = (answer: DnsAnswer) =>
	`Answer: ${answer.rcode} ${answer.addresses.join(", ")}`.trim();

function certificateCheck(
	checks: Checks,
	panel: string,
	cert: GatewayStatus["certificate"],
): void {
	checks.push(
		"certificate",
		`The certificate for ${panel} is valid`,
		cert.state === "valid"
			? "pass"
			: cert.state === "expiring"
				? "warn"
				: "fail",
		cert.state === "valid" || cert.state === "expiring"
			? `Issued by ${cert.issuer ?? "unknown"}.`
			: (cert.message ?? `Certificate state: ${cert.state}.`),
		cert.state === "valid"
			? null
			: "Open Settings > Names & DNS and press Renew.",
	);
}

// ---- Tailscale mode ---------------------------------------------------------------------------------------------------

export async function verifyTailscale(
	ctx: TailscaleVerifyContext,
): Promise<VerifyCheck[]> {
	const checks = new Checks();
	if (!ctx.names) {
		checks.push(
			"names",
			"The gateway has names",
			"fail",
			"No names are set.",
			"Set up the gateway (Settings > Names & DNS) first.",
		);
		return checks.list;
	}
	const ip = ctx.tailscaleIp;
	const zone = zoneOf(ctx.names);
	const panel = panelHost(ctx.names);
	checks.push(
		"unit",
		"The DNS service is running",
		ctx.unitActive ? "pass" : "fail",
		ctx.unitActive ? "neo-dns-ts is active." : "neo-dns-ts is not running.",
		ctx.unitActive
			? null
			: "Switch the Tailscale DNS on, or: sudo systemctl status neo-dns-ts",
	);
	if (!ip) {
		for (const [id, label] of [
			["panel-name", `${panel} answers the Tailscale address`],
			["wildcard", `Any name under ${zone} answers the same`],
			["refuses-others", "Other domains are refused"],
			["split-dns", `Split DNS from the tailnet for ${zone}`],
		] as const)
			checks.push(id, label, "skipped", "Tailscale is not running.");
	} else {
		const asked = await ctx.query(ip, panel, { timeoutMs: 3000 });
		checks.push(
			"panel-name",
			`${panel} answers ${ip} at ${ip}:53`,
			only(asked, ip) ? "pass" : "fail",
			only(asked, ip) ? `${panel} is ${ip}.` : said(asked),
			only(asked, ip)
				? null
				: "Switch the Tailscale DNS off and on again, then verify.",
		);
		const wild = await ctx.query(ip, `verify-${hex()}.${zone}`, {
			timeoutMs: 3000,
		});
		checks.push(
			"wildcard",
			`A random name under ${zone} answers the same`,
			only(wild, ip) ? "pass" : "fail",
			only(wild, ip) ? "The wildcard answers." : `Answer: ${wild.rcode}`,
			only(wild, ip)
				? null
				: "The instance should answer every name of the zone; switch it off and on again.",
		);
		const other = await ctx.query(ip, "example.com", { timeoutMs: 3000 });
		const refused = other.addresses.length === 0 && other.rcode === "REFUSED";
		checks.push(
			"refuses-others",
			"Other domains are refused",
			refused ? "pass" : "fail",
			refused ? "example.com is REFUSED (not forwarded)." : said(other),
			refused
				? null
				: "The instance must not answer other domains; switch it off and report this.",
		);
	}
	certificateCheck(checks, panel, ctx.certificate);
	publicLeak(checks, panel, await publicAnswer(ctx, panel), null);
	if (ip) {
		const resolver = ctx.tailscaleResolver ?? TAILSCALE_RESOLVER;
		const split = await ctx.query(resolver, panel, { timeoutMs: 3000 });
		const ok = only(split, ip);
		checks.push(
			"split-dns",
			`Split DNS from the tailnet: ${panel} at ${resolver}`,
			ok ? "pass" : "fail",
			ok ? `The tailnet resolves ${panel} to ${ip}.` : said(split),
			ok
				? null
				: `Tailscale admin console > DNS > Add nameserver > Custom: ${ip}, Restrict to domain: ${zone}`,
		);
	}
	return checks.list;
}

const publicAnswer = (ctx: VerifyContext, name: string) =>
	ctx.query(ctx.publicResolver ?? PUBLIC_RESOLVER, name, { timeoutMs: 4000 });

/**
 * The leak check. Without the public wildcard the panel's name must not be public at all (a public record is a WARN with
 * the fix); with it, the record must exist and point at the LAN address (and only there).
 */
function publicLeak(
	checks: Checks,
	panel: string,
	pub: DnsAnswer,
	wildcardIp: string | null,
): void {
	if (wildcardIp !== null) {
		if (only(pub, wildcardIp))
			checks.push(
				"public-dns",
				`The public wildcard points at ${wildcardIp}`,
				"pass",
				`${panel} is ${wildcardIp} in public DNS (a private address, no names are published).`,
			);
		else if (pub.addresses.length > 0)
			checks.push(
				"public-dns",
				`The public wildcard points at ${wildcardIp}`,
				"fail",
				`${panel} is ${pub.addresses.join(", ")} in public DNS.`,
				"Switch the public wildcard off and on again; delete other A records for the name at Cloudflare.",
			);
		else
			checks.push(
				"public-dns",
				`The public wildcard points at ${wildcardIp}`,
				"warn",
				pub.rcode === "NXDOMAIN" || pub.rcode === "NODATA"
					? "Public DNS does not have the record yet."
					: "Public DNS did not answer.",
				"Wait a minute (resolvers cache the earlier answer for a while) and verify again.",
			);
		return;
	}
	if (pub.addresses.length > 0)
		checks.push(
			"public-dns",
			`Public DNS has no record for ${panel}`,
			"warn",
			`${panel} is public at ${pub.addresses.join(", ")}.`,
			"Delete the record at Cloudflare: the private name should be known to your own networks only.",
		);
	else if (pub.rcode === "NXDOMAIN" || pub.rcode === "NODATA")
		checks.push(
			"public-dns",
			`Public DNS has no record for ${panel}`,
			"pass",
			"No public record.",
		);
	else
		checks.push(
			"public-dns",
			`Public DNS has no record for ${panel}`,
			"skipped",
			"Public DNS did not answer; the check was skipped.",
		);
}

// ---- LAN mode ---------------------------------------------------------------------------------------------------------

const ROUTER_FIX =
	"Open the router guide below and follow the steps, then press Verify again.";

export async function verifyLan(ctx: LanVerifyContext): Promise<VerifyCheck[]> {
	const checks = new Checks();
	if (!ctx.names) {
		checks.push(
			"names",
			"The gateway has names",
			"fail",
			"No names are set.",
			"Set up the gateway (Settings > Names & DNS) first.",
		);
		return checks.list;
	}
	const zone = zoneOf(ctx.names);
	const panel = panelHost(ctx.names);
	const ip = ctx.lanIp;

	if (ctx.publicWildcard) {
		checks.push(
			"unit",
			"The LAN DNS service is off while the public wildcard is on",
			"skipped",
			"The public wildcard answers instead; neod's LAN DNS server is not used.",
		);
	} else {
		checks.push(
			"unit",
			"The DNS service is running",
			ctx.unitActive ? "pass" : "fail",
			ctx.unitActive ? "neo-dns-lan is active." : "neo-dns-lan is not running.",
			ctx.unitActive
				? null
				: "Switch the LAN DNS on, or: sudo systemctl status neo-dns-lan",
		);
	}

	if (!ip || ctx.publicWildcard) {
		const why = ip
			? "The public wildcard is on."
			: "The host has no LAN address.";
		for (const [id, label] of [
			["panel-name", `${panel} answers the LAN address`],
			["wildcard", `Any name under ${zone} answers the same`],
			["forwarding", "Other names are forwarded"],
			["no-loop", "No resolver sends queries back to neod"],
		] as const)
			checks.push(id, label, "skipped", why);
	} else {
		const asked = await ctx.query(ip, panel, { timeoutMs: 3000 });
		checks.push(
			"panel-name",
			`${panel} answers ${ip} at ${ip}:53`,
			only(asked, ip) ? "pass" : "fail",
			only(asked, ip) ? `${panel} is ${ip}.` : said(asked),
			only(asked, ip)
				? null
				: "Switch the LAN DNS off and on again, then verify.",
		);
		const wild = await ctx.query(ip, `verify-${hex()}.${zone}`, {
			timeoutMs: 3000,
		});
		checks.push(
			"wildcard",
			`A random name under ${zone} answers the same`,
			only(wild, ip) ? "pass" : "fail",
			only(wild, ip) ? "The wildcard answers." : `Answer: ${wild.rcode}`,
			only(wild, ip)
				? null
				: "The instance should answer every name of the zone; switch it off and on again.",
		);
		const fwd = await ctx.query(ip, "example.com", { timeoutMs: 4000 });
		checks.push(
			"forwarding",
			"Other names are forwarded",
			fwd.addresses.length > 0 ? "pass" : "fail",
			fwd.addresses.length > 0
				? "example.com resolves through the instance."
				: said(fwd),
			fwd.addresses.length > 0
				? null
				: `The upstreams (${ctx.upstreams.join(", ")}) did not answer. Check the list under LAN mode.`,
		);
		await noLoop(checks, ctx, ip, fwd.addresses.length > 0);
	}

	await routerPath(checks, ctx, zone);
	certificateCheck(checks, panel, ctx.certificate);
	publicLeak(
		checks,
		panel,
		await publicAnswer(ctx, panel),
		ctx.publicWildcard ? ip : null,
	);
	checks.push(
		"client-notes",
		"Notes for devices",
		"pass",
		"Android Private DNS (set to Automatic or Off for this network) and a browser's DNS-over-HTTPS setting bypass the router's DNS, so they cannot see these names in LAN mode. Devices on Tailscale mode are not affected. The public wildcard works with them, unless the router drops private answers.",
	);
	return checks.list;
}

/**
 * The upstreams must not be this host, and none may send the instance's own queries back to it. The second is probed
 * with a name nobody hosts: an upstream that is honest says NXDOMAIN at once, a loop makes dnsmasq's loop detection answer
 * SERVFAIL (or the query run into the timeout). A router that forwards only the zone to neo is the supported set-up and
 * not a loop: the zone is answered by the instance itself and never sent upstream.
 */
async function noLoop(
	checks: Checks,
	ctx: LanVerifyContext,
	lanIp: string,
	forwardingWorks: boolean,
): Promise<void> {
	const label = "No resolver sends queries back to neod";
	const own = new Set([...ctx.ownAddresses, lanIp]);
	const self = ctx.upstreams.filter((u) => own.has(u));
	if (self.length > 0) {
		checks.push(
			"no-loop",
			label,
			"fail",
			`${self.join(", ")} is this host: every query would come back to the instance.`,
			"Remove it from the upstream list under LAN mode.",
		);
		return;
	}
	if (!forwardingWorks) {
		checks.push(
			"no-loop",
			label,
			"skipped",
			"Forwarding does not work yet; fix that first.",
		);
		return;
	}
	const answer = await ctx.query(
		lanIp,
		`loop-${hex()}.neo-loop-check.invalid`,
		{
			timeoutMs: 5000,
		},
	);
	const looping = answer.rcode === "SERVFAIL" || answer.rcode === "TIMEOUT";
	checks.push(
		"no-loop",
		label,
		looping ? "fail" : "pass",
		looping
			? `A name nobody hosts got ${answer.rcode} instead of NXDOMAIN: an upstream probably forwards queries back to this host.`
			: "A name nobody hosts is answered by the upstreams, not looped back.",
		looping
			? "Check which resolver the upstreams use: none of them may have this host's LAN address as its own DNS server. Remove the culprit from the upstream list under LAN mode."
			: null,
	);
}

/** Asks the router (the default gateway) for a random name of the zone: does it forward it, and does it keep the answer? */
async function routerPath(
	checks: Checks,
	ctx: LanVerifyContext,
	zone: string,
): Promise<void> {
	const label = "The router forwards the zone to neod";
	const router = ctx.routerIp;
	const ip = ctx.lanIp;
	if (!router || !ip) {
		checks.push(
			"router-path",
			label,
			"skipped",
			"No default gateway was found on this host.",
		);
		return;
	}
	const answer = await ctx.query(router, `verify-${hex()}.${zone}`, {
		timeoutMs: 3000,
	});
	if (only(answer, ip)) {
		checks.push(
			"router-path",
			label,
			"pass",
			`${router} answers ${ip} for a name under ${zone}.`,
		);
	} else if (answer.rcode === "NXDOMAIN") {
		checks.push(
			"router-path",
			label,
			"fail",
			`The router does not forward ${zone} to ${ip}.`,
			ROUTER_FIX,
		);
	} else if (
		answer.addresses.length === 0 ||
		answer.addresses.every((a) => a === "0.0.0.0")
	) {
		if (answer.rcode === "NOERROR" || answer.rcode === "NODATA")
			checks.push(
				"router-path",
				label,
				"fail",
				`The router drops private answers (DNS rebind protection): add an exception for ${zone}.`,
				ROUTER_FIX,
			);
		else
			checks.push(
				"router-path",
				label,
				"warn",
				`The router at ${router} did not give an answer (${answer.rcode}).`,
				"Check that the router is this host's DNS server and answers DNS queries from it.",
			);
	} else {
		checks.push(
			"router-path",
			label,
			"fail",
			`The router answers ${answer.addresses.join(", ")} instead of ${ip}.`,
			ROUTER_FIX,
		);
	}
}
