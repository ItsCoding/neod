import { AccessPolicy, type RouteOwner, type RouteUpstream } from "@neo/shared";
import { eq } from "drizzle-orm";
import { publicName } from "../app-login/public-names.js";
import type { Db } from "../db/open.js";
import { publicHostname } from "../db/schema.js";
import type { CaddyTunnelInput, TunnelRoute } from "../gateway/caddy-config.js";
import type { GatewayService } from "../gateway/service.js";
import { machineUpstreamCheck } from "../machines/web-address.js";
import type { ProxyIpam } from "../stacks/ipam.js";
import type { StackStore } from "../stacks/store.js";

// 3.8: what Caddy's `tunnel` server serves, from the `public_hostname` rows (3.11 fills them). Null while there is no
// enabled row (Cloudflare is not set up): the `tunnel` server is then absent from Caddy's configuration.

export interface TunnelInputDeps {
	db: Db;
	store: StackStore;
	ipam: ProxyIpam;
	port: number;
	ingressPort: number;
	/** The unix socket of neo-drop-public; a `drop` row is served only when it is known. */
	dropSocket?: string;
	/** The unix socket of neo-signin-public; given only with the feature on, and a `signin` row is served only then. */
	signinSocket?: string;
	/** The upstream of a machine's public name (see `machineUpstream`), or null when it must not be served now. */
	machineRoute: (row: MachineTargetRow) => RouteUpstream | null;
}

/** What a machine's public name stores of its target: the `public_hostname` columns that `machineUpstream` reads. */
export interface MachineTargetRow {
	machineId: string;
	machineHost: string | null;
	port: number | null;
	machineScheme: "http" | "https" | null;
	machineTlsInsecure: boolean | null;
}

/**
 * The tunnel rule for a machine's upstream: the same one as for its internal route (a private RFC 1918 address). The
 * gateway policies (loopback, this host's own addresses, Tailscale) were applied by `machineRoute`; this one does not
 * depend on how the caller found the upstream.
 */
function machineTunnelUpstreamOk(upstream: RouteUpstream): boolean {
	try {
		machineUpstreamCheck(upstream);
		return true;
	} catch {
		return false;
	}
}

/** What `machineUpstream` needs of the gateway. */
export type MachineRouteGateway = Pick<GatewayService, "assertUpstream">;

/**
 * The upstream of a machine's public name: the target the name was saved with (its pinned address, port and scheme), as long
 * as the gateway's policies for machines still accept it (a rule added after the name was saved stops the public name too).
 * Fail closed on the machine as well: the name is served only while the machine is running AND reports exactly the address
 * the name was saved with. A stopped machine, or one with a new lease, may have given the old address to another device of the
 * LAN; a guest that reports another address can only take its own names offline, never move them. A name without a complete
 * target (an old name whose machine had no web address) is not served.
 *
 * Pure (the gateway, the machine and the row are arguments) so that `Publishing` and the real-host scenario use the same code.
 */
export function machineUpstream(
	gateway: MachineRouteGateway | undefined,
	machine: { state: string; ip: string | null } | undefined,
	row: MachineTargetRow,
): RouteUpstream | null {
	if (!gateway || machine?.state !== "running") return null;
	const { machineHost: host, port, machineScheme: scheme } = row;
	if (!host || port === null || !scheme) return null;
	if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
	if (machine.ip !== host) return null;
	const upstream: RouteUpstream = {
		host,
		port,
		scheme,
		tlsInsecure: scheme === "https" && row.machineTlsInsecure === true,
	};
	const owner: RouteOwner = { kind: "machine", uuid: row.machineId };
	try {
		gateway.assertUpstream(owner, upstream);
	} catch {
		return null;
	}
	return upstream;
}

/**
 * Whether neod knows that Cloudflare Access protects this name: a policy was asked for and Cloudflare has an application
 * for it. Anything else, also a stored value that cannot be read, counts as not protected.
 */
function behindAccess(row: typeof publicHostname.$inferSelect): boolean {
	const policy = AccessPolicy.safeParse(row.access);
	return policy.success && policy.data.mode === "access" && !!row.accessAppId;
}

/**
 * A stack's or a machine's name with a policy behind Access (or a told one whose policy neod cannot read), whether or
 * not Cloudflare has its application yet: with sign-in to apps neod is asked about each request to it, and refuses where
 * it cannot check.
 */
function askedAbout(db: Db, row: typeof publicHostname.$inferSelect) {
	const policy = AccessPolicy.safeParse(row.access);
	const { tellApp } = publicName(db, row.id);
	return (policy.success ? policy.data.mode === "access" : tellApp)
		? { check: { tellApp } }
		: {};
}

/**
 * Where the public name of a stack or a machine leads now, or null while it cannot be served. The tunnel's routes are built
 * from this, and the check of a public address holds what a route says of itself against it.
 */
export function publicUpstream(
	d: Pick<TunnelInputDeps, "store" | "ipam" | "machineRoute">,
	row: typeof publicHostname.$inferSelect,
): RouteUpstream | null {
	if (row.kind === "stack" && row.stackId && row.service && row.port) {
		const held = d.ipam
			.forStack(row.stackId)
			.find((a) => a.service === row.service);
		// a stack that was never deployed has no address yet: its name is added once it has
		if (!d.store.byId(row.stackId) || !held) return null;
		return {
			host: held.ip,
			port: row.port,
			scheme: "http",
			tlsInsecure: false,
		};
	}
	if (row.kind !== "machine" || !row.machineId) return null;
	// The name stores its own target (pinned when it was saved): a web address of the machine plays no part.
	const upstream = d.machineRoute({ ...row, machineId: row.machineId });
	return upstream && machineTunnelUpstreamOk(upstream) ? upstream : null;
}

export function tunnelInput(d: TunnelInputDeps): CaddyTunnelInput | null {
	const rows = d.db
		.select()
		.from(publicHostname)
		.where(eq(publicHostname.enabled, true))
		.all()
		.filter((r) => r.dnsState === "ok" || r.dnsState === "pending");
	if (rows.length === 0) return null;
	const routes: TunnelRoute[] = [];
	let hooksHostname: string | null = null;
	let panelHostname: string | null = null;
	let dropHostname: string | null = null;
	let signinHostname: string | null = null;
	for (const row of rows) {
		const access = behindAccess(row) ? { cloudflareAccess: true } : {};
		if (row.kind === "drop") {
			// Public, no Access: the guests of a link have no login. The route goes to neo-drop-public, never to the panel's listener.
			if (d.dropSocket === undefined) continue;
			dropHostname = row.hostname;
			routes.push({
				host: row.hostname,
				to: { kind: "drop" },
				pathPrefix: null,
			});
		} else if (row.kind === "signin") {
			// Public, never behind Access: apps and Cloudflare sign people in there. To neo-signin-public's socket only.
			if (d.signinSocket === undefined) continue;
			signinHostname = row.hostname;
			routes.push({
				host: row.hostname,
				to: { kind: "signin" },
				pathPrefix: null,
			});
		} else if (row.kind === "hooks") {
			hooksHostname = row.hostname;
			routes.push({
				host: row.hostname,
				to: { kind: "ingress" },
				pathPrefix: "/hooks/",
				...access,
			});
		} else if (row.kind === "panel") {
			panelHostname = row.hostname;
			routes.push({
				host: row.hostname,
				to: { kind: "ingress" },
				pathPrefix: null,
				...access,
			});
		} else if (row.kind === "stack" || row.kind === "machine") {
			const upstream = publicUpstream(d, row);
			if (!upstream) continue;
			routes.push({
				host: row.hostname,
				to: { kind: "upstream", upstream },
				pathPrefix: null,
				...access,
				...askedAbout(d.db, row),
			});
		}
	}
	return {
		port: d.port,
		ingressPort: d.ingressPort,
		hooksHostname,
		panelHostname,
		routes,
		// only when there is a Drop name: every other input stays exactly as it was
		...(dropHostname !== null && d.dropSocket !== undefined
			? { dropHostname, dropSocket: d.dropSocket }
			: {}),
		...(signinHostname !== null && d.signinSocket !== undefined
			? { signinHostname, signinSocket: d.signinSocket }
			: {}),
	};
}
