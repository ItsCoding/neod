import type { IdentityProvider } from "@neo/shared";
import * as access from "./access.js";
import { CloudflareError } from "./client.js";
import * as dns from "./dns.js";
import type { HealthInput, Read, RowFacts } from "./findings.js";
import type { Guard } from "./guard.js";
import type { RequiredScope } from "./settings.js";
import * as tunnel from "./tunnel.js";

// Collecting the facts for the health report: only GET requests, one read per area, each in its own try so that a
// permission the token lacks (or a Cloudflare that does not answer) costs one area, not the whole report. Whether a read
// is allowed is decided by the permissions the last token probe found missing, and again by Cloudflare's own 401/403.

export interface CollectDeps {
	guard: Guard;
	dns: dns.DnsDeps;
	access: access.AccessDeps;
	tunnel: tunnel.TunnelDeps;
}

export interface CollectOptions {
	deps: CollectDeps;
	missing: readonly RequiredScope[];
	tunnelId: string;
	caddyPort: number;
	rows: RowFacts[];
	routed: readonly string[];
	teamDomain: string | null;
	sessionDuration: string;
	defaultIds: readonly string[] | null;
	knownIdps: readonly IdentityProvider[] | null;
	/** Whether the Access areas are used at all (a team is set up); without it the Access reads are not needed. */
	needsAccess: boolean;
}

async function read<T>(
	need: RequiredScope[],
	missing: readonly RequiredScope[],
	fn: () => Promise<T>,
): Promise<Read<T>> {
	const lacking = need.find((n) => missing.includes(n));
	if (lacking) return { ok: false, why: "scope", scope: lacking };
	try {
		return { ok: true, value: await fn() };
	} catch (error) {
		if (
			error instanceof CloudflareError &&
			(error.status === 401 || error.status === 403)
		)
			return {
				ok: false,
				why: "scope",
				scope: need[need.length - 1] ?? "dns_edit",
			};
		return { ok: false, why: "failed" };
	}
}

/** Reads Cloudflare (GET only) and returns what `evaluate` needs. */
export async function collect(o: CollectOptions): Promise<HealthInput> {
	const { deps } = o;
	const names = [
		...new Set(
			o.rows.filter((r) => r.enabled).map((r) => r.hostname.toLowerCase()),
		),
	];
	const dnsRead = await read(["zone_read", "dns_edit"], o.missing, async () => {
		const byHost = new Map<string, dns.DnsRecord[]>();
		for (const name of names)
			byHost.set(name, await dns.lookup(deps.dns, name));
		return { byHost, tagged: await dns.taggedRecords(deps.dns) };
	});
	const accessRead = await read(["access_apps_edit"], o.missing, async () => {
		const apps = await access.listApps(deps.access);
		const wanted = new Set(
			o.rows.flatMap((r) => (r.accessAppId ? [r.accessAppId] : [])),
		);
		const policies = new Map<string, access.PolicyInfo[]>();
		const guarded = o.rows
			.filter((r) => r.enabled && r.policy.mode === "access")
			.map((r) => r.hostname.toLowerCase());
		let foreignRead = 0;
		// Path-scoped and exact foreign applications first: if the cap is reached, the plain wildcards are the ones left unread.
		const rank = (a: access.AppInfo) =>
			guarded.some((h) => {
				const c = access.coverage(a, h);
				return c && (c.path || c.exact);
			})
				? 0
				: 1;
		for (const app of [...apps].sort((a, b) => rank(a) - rank(b))) {
			const ours = app.name.startsWith(access.APP_PREFIX) || wanted.has(app.id);
			if (!ours) {
				// A foreign application is read only when it covers one of the guarded names (its policy goes into the
				// sentence); one that cannot be read is left out and the report says "could not be read".
				if (
					foreignRead >= 30 ||
					!guarded.some((h) => access.coverage(app, h) !== null)
				)
					continue;
				foreignRead += 1;
				try {
					policies.set(app.id, await access.listPolicies(deps.access, app.id));
				} catch {
					// left out
				}
				continue;
			}
			policies.set(app.id, await access.listPolicies(deps.access, app.id));
		}
		return { apps, policies };
	});
	const idps: Read<IdentityProvider[]> = o.needsAccess
		? await read(["access_org_read"], o.missing, () =>
				access.listIdentityProviders(deps.access),
			)
		: { ok: true, value: [] };
	const conn = await read(["tunnel_edit"], o.missing, () =>
		tunnel.connections(deps.tunnel, o.tunnelId),
	);
	const ingress = await read(["tunnel_edit"], o.missing, () =>
		tunnel.getIngress(deps.tunnel, o.tunnelId),
	);
	return {
		guard: deps.guard,
		tokenValid: true,
		tunnelId: o.tunnelId,
		caddyPort: o.caddyPort,
		rows: o.rows,
		routed: o.routed,
		teamDomain: o.teamDomain,
		sessionDuration: o.sessionDuration,
		defaultIds: o.defaultIds,
		knownIdps: o.knownIdps,
		dns: dnsRead,
		access: accessRead,
		idps,
		tunnel: conn,
		ingress,
	};
}
