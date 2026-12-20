import { type CloudflareClient, CloudflareError, pathId } from "./client.js";
import type { RequiredScope } from "./settings.js";

// Is the management token alive and does it hold the five permissions the owner was told to give it? One read-only probe
// per permission (a token that can edit can read), no write is ever made to find out. Cached by the service for
// 30 minutes; writes pause with a clear status while a scope is missing.
// (the same probe-per-permission idea and the 401/403 reading; neo's five permissions replace the workspace ones).

/** A result older than this no longer counts. */
export const HEALTH_MAX_AGE_MS = 30 * 60 * 1000;

export interface Probed {
	valid: boolean;
	missing: RequiredScope[];
	account: { id: string; name: string } | null;
	zone: { id: string; name: string } | null;
}

interface ZoneInfo {
	id: string;
	name: string;
}

/** The zone that holds `base`: the base itself, then each parent down to two labels. */
export function zoneCandidates(base: string): string[] {
	const labels = base.split(".");
	const out: string[] = [];
	for (let i = 0; i <= labels.length - 2; i++)
		out.push(labels.slice(i).join("."));
	return out;
}

const forbidden = (error: unknown): boolean =>
	error instanceof CloudflareError &&
	(error.status === 403 || error.status === 401);

/** The first account the token can see; null when it sees none or may not list them. */
async function firstAccount(
	client: CloudflareClient,
): Promise<Probed["account"]> {
	try {
		const accounts = await client.call<Array<{ id: string; name: string }>>(
			"GET",
			"/accounts",
		);
		const first = accounts?.[0];
		return first ? { id: first.id, name: first.name } : null;
	} catch (error) {
		if (!forbidden(error)) throw error;
		return null;
	}
}

/**
 * Verifies the token and probes the five permissions. `base` is the gateway's base domain (the zone is searched from it
 * upwards); null while the gateway has no names yet, in which case the zone permissions are probed with a plain list.
 * A network error or a 5xx is not an answer: it is thrown, and the caller keeps the earlier result.
 */
export async function probeToken(
	client: CloudflareClient,
	base: string | null,
): Promise<Probed> {
	const invalid: Probed = {
		valid: false,
		missing: [],
		account: null,
		zone: null,
	};
	// A user token answers at /user/tokens/verify. An account-owned token (cfat_...) is unknown there (401/403): its
	// own account is looked up and the token verified at /accounts/<id>/tokens/verify.
	let valid = false;
	let userToken = true;
	try {
		const verified = await client.call<{ status?: string }>(
			"GET",
			"/user/tokens/verify",
		);
		valid = verified?.status === "active";
		userToken = typeof verified?.status === "string";
	} catch (error) {
		if (!forbidden(error)) throw error;
		userToken = false;
	}

	// A user token that Cloudflare calls disabled ends here, as before.
	const account = valid || !userToken ? await firstAccount(client) : null;
	if (!valid && !userToken && account) {
		try {
			const verified = await client.call<{ status?: string }>(
				"GET",
				`/accounts/${pathId(account.id)}/tokens/verify`,
			);
			valid = verified?.status === "active";
		} catch (error) {
			if (!forbidden(error)) throw error;
		}
	}
	if (!valid) return invalid;

	const missing: RequiredScope[] = [];

	let zone: Probed["zone"] = null;
	try {
		if (base) {
			for (const candidate of zoneCandidates(base)) {
				const found = await client.call<ZoneInfo[]>("GET", "/zones", {
					query: { name: candidate, per_page: "1" },
				});
				if (found?.[0]) {
					zone = { id: found[0].id, name: found[0].name };
					break;
				}
			}
		} else {
			await client.call("GET", "/zones", { query: { per_page: "1" } });
		}
	} catch (error) {
		if (!forbidden(error)) throw error;
		missing.push("zone_read");
	}

	const probe = async (
		scope: RequiredScope,
		path: string,
		query?: Record<string, string>,
	) => {
		try {
			await client.call("GET", path, query ? { query } : {});
		} catch (error) {
			if (!forbidden(error)) throw error;
			missing.push(scope);
		}
	};
	if (account) {
		const a = `/accounts/${pathId(account.id)}`;
		await probe("tunnel_edit", `${a}/cfd_tunnel`, {
			per_page: "1",
			is_deleted: "false",
		});
		await probe("access_apps_edit", `${a}/access/apps`, { per_page: "1" });
		await probe("access_org_read", `${a}/access/organizations`);
	} else {
		missing.push("tunnel_edit", "access_apps_edit", "access_org_read");
	}
	if (zone)
		await probe("dns_edit", `/zones/${pathId(zone.id)}/dns_records`, {
			per_page: "1",
		});
	else missing.push("dns_edit"); // no zone found or readable: DNS cannot be edited either
	return { valid: true, missing, account, zone };
}
