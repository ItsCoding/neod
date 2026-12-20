import { randomBytes } from "node:crypto";
import {
	type BaseDomain,
	DEFAULT_SUB,
	isPrivateIpv4,
	NeoError,
	plainLine,
} from "@neo/shared";
import { z } from "zod";

// The Cloudflare API calls the gateway needs, and no others: verify the token, find the zone, prove that the token can
// create and delete a TXT record there (that is what the DNS-01 challenge does). The token travels in the
// `Authorization` header only: never in a URL, a log line or an error message.

export interface CloudflareOptions {
	/** `NEO_CLOUDFLARE_API`, default https://api.cloudflare.com/client/v4 (tests point it at a fake). */
	api: string;
	fetch?: typeof fetch;
	/** The sub-domain of the zone the check record is made under. Default `lab`. */
	sub?: string;
	timeoutMs?: number;
}

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

const Envelope = z.object({
	success: z.boolean().optional(),
	result: z.unknown().optional(),
});
const VerifyResult = z.object({ status: z.string() });
const AccountList = z.array(
	z.object({ id: z.string().regex(/^[a-f0-9]{16,64}$/) }),
);
const ZoneList = z.array(
	z.object({ id: z.string().regex(/^[a-f0-9]{16,64}$/), name: z.string() }),
);
const RecordList = z.array(
	z.object({ id: z.string().regex(/^[a-f0-9]{16,64}$/) }),
);
const Created = z.object({ id: z.string().regex(/^[a-f0-9]{16,64}$/) });

const CHECK_PREFIX = "_neo-check-";

class Client {
	constructor(
		private readonly token: string,
		private readonly opts: CloudflareOptions,
	) {}

	async call(
		method: "GET" | "POST" | "PUT" | "DELETE",
		path: string,
		body?: unknown,
	): Promise<{ status: number; result: unknown }> {
		const doFetch = this.opts.fetch ?? fetch;
		let response: Response;
		try {
			response = await doFetch(`${this.opts.api}${path}`, {
				method,
				headers: {
					authorization: `Bearer ${this.token}`,
					accept: "application/json",
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
				redirect: "error",
			});
		} catch (error) {
			// The message of a network error can name the URL; it never has the token (that is in a header), but say less anyway.
			const timeout = error instanceof Error && error.name === "TimeoutError";
			throw new NeoError(
				"UNAVAILABLE",
				timeout
					? "Cloudflare did not answer in time"
					: "Could not reach Cloudflare",
			);
		}
		let json: unknown = null;
		try {
			json = await response.json();
		} catch {
			// not JSON: leave null
		}
		const envelope = Envelope.safeParse(json);
		const result =
			envelope.success && response.ok && envelope.data.success !== false
				? (envelope.data.result ?? null)
				: undefined;
		return { status: response.status, result };
	}
}

/** The zones to try for a base domain: the base itself, then each parent down to two labels. */
export function zoneCandidates(base: string): string[] {
	const labels = base.split(".");
	const out: string[] = [];
	for (let i = 0; i <= labels.length - 2; i++)
		out.push(labels.slice(i).join("."));
	return out;
}

export const TOKEN_NOT_ACTIVE = "The token is not active";
/** Said when the token is unknown as a user token and its account cannot be found to ask there. */
export const ACCOUNT_TOKEN_UNREADABLE = `${TOKEN_NOT_ACTIVE}, or it is an account token that cannot see its account. Give an account token the permission Account Settings: Read, or create a user token (My Profile > API Tokens).`;

/**
 * Whether Cloudflare calls the token active. A user token verifies at `/user/tokens/verify`. An account-owned token
 * (`cfat_...`) is unknown there (401/403), so the account is looked up (`GET /accounts`, the first one the token can
 * see) and the token verified at `/accounts/<id>/tokens/verify`. A user token that Cloudflare knows but calls
 * disabled is answered at once, with the same words as before.
 */
async function verifyToken(client: Client): Promise<void> {
	const user = VerifyResult.safeParse(
		(await client.call("GET", "/user/tokens/verify")).result,
	);
	if (user.success) {
		if (user.data.status === "active") return;
		throw new NeoError("INVALID", TOKEN_NOT_ACTIVE);
	}
	const accounts = AccountList.safeParse(
		(await client.call("GET", "/accounts")).result,
	);
	const account = accounts.success ? accounts.data[0] : undefined;
	if (!account) throw new NeoError("INVALID", ACCOUNT_TOKEN_UNREADABLE);
	const verified = VerifyResult.safeParse(
		(await client.call("GET", `/accounts/${account.id}/tokens/verify`)).result,
	);
	if (!verified.success || verified.data.status !== "active")
		throw new NeoError("INVALID", TOKEN_NOT_ACTIVE);
}

/**
 * Checks a Cloudflare API token for the gateway: it is active, it can read the zone that holds `base`, and it can
 * create and delete a TXT record `_neo-check-<8 hex>.<sub>.<base>`. Throws INVALID with a sentence the owner can act on.
 */
export async function checkCloudflareToken(
	token: string,
	base: BaseDomain,
	opts: CloudflareOptions,
): Promise<{ zone: string; zoneId: string }> {
	const client = new Client(token, opts);
	await verifyToken(client);

	let found: { id: string; name: string } | undefined;
	for (const candidate of zoneCandidates(base)) {
		const answer = await client.call(
			"GET",
			`/zones?name=${encodeURIComponent(candidate)}&per_page=1`,
		);
		const zones = ZoneList.safeParse(answer.result);
		const zone = zones.success ? zones.data[0] : undefined;
		if (zone && zone.name === candidate) {
			found = zone;
			break;
		}
	}
	if (!found)
		throw new NeoError("INVALID", `The token cannot read the zone ${base}`);

	// Leftovers of an earlier check whose delete failed: removed first, and a failure to remove one is not an error.
	const stale = await client.call(
		"GET",
		`/zones/${found.id}/dns_records?type=TXT&name.startswith=${CHECK_PREFIX}&per_page=50`,
	);
	const staleRecords = RecordList.safeParse(stale.result);
	if (staleRecords.success) {
		for (const record of staleRecords.data) {
			await client
				.call("DELETE", `/zones/${found.id}/dns_records/${record.id}`)
				.catch(() => undefined);
		}
	}

	const name = `${CHECK_PREFIX}${randomBytes(4).toString("hex")}.${opts.sub ?? DEFAULT_SUB}.${base}`;
	const created = await client.call("POST", `/zones/${found.id}/dns_records`, {
		type: "TXT",
		name,
		content: "neod checks that this token can answer the certificate challenge",
		ttl: 60,
	});
	const record = Created.safeParse(created.result);
	if (!record.success)
		throw new NeoError(
			"INVALID",
			`The token cannot edit DNS records in ${base}`,
		);
	// The record must not stay; a failed delete is retried by the next check (the stale sweep above).
	await client
		.call("DELETE", `/zones/${found.id}/dns_records/${record.data.id}`)
		.catch(() => undefined);

	return { zone: plainLine(found.name), zoneId: found.id };
}

// ---- the public wildcard record (2b.4) -------------------------------------------------------------------------------

const PUBLIC_TTL = 300;

/** `*.<sub>.<base>`: one wildcard label in front of a plain DNS name. Nothing else is ever created or deleted. */
const WildcardName = z
	.string()
	.max(253)
	.regex(
		/^\*\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/,
	);

async function wildcardRecords(
	client: Client,
	zoneId: string,
	name: string,
): Promise<string[]> {
	const answer = await client.call(
		"GET",
		`/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(name)}&per_page=20`,
	);
	if (answer.result === undefined)
		throw new NeoError(
			"INVALID",
			"The token cannot read DNS records in the zone",
		);
	const records = RecordList.safeParse(answer.result);
	return records.success ? records.data.map((r) => r.id) : [];
}

/**
 * Creates or updates the one A record `*.<zone>` -> `ip` (not proxied: the answer is a private address Cloudflare cannot
 * reach). The name must be a wildcard of a plain DNS name and `ip` a private IPv4 address; an existing record of that
 * name is updated in place and any duplicates are removed.
 */
export async function upsertWildcardRecord(
	token: string,
	zoneId: string,
	name: string,
	ip: string,
	opts: CloudflareOptions,
): Promise<void> {
	if (!WildcardName.safeParse(name).success)
		throw new NeoError("INVALID", "That is not a wildcard name");
	if (!isPrivateIpv4(ip))
		throw new NeoError(
			"INVALID",
			"Only a private LAN address (10.x, 172.16-31.x, 192.168.x) may be published",
		);
	if (!/^[a-f0-9]{16,64}$/.test(zoneId))
		throw new NeoError("INVALID", "That is not a Cloudflare zone");
	const client = new Client(token, opts);
	const [first, ...extra] = await wildcardRecords(client, zoneId, name);
	const body = {
		type: "A",
		name,
		content: ip,
		ttl: PUBLIC_TTL,
		proxied: false,
	};
	const written = first
		? await client.call("PUT", `/zones/${zoneId}/dns_records/${first}`, body)
		: await client.call("POST", `/zones/${zoneId}/dns_records`, body);
	if (!Created.safeParse(written.result).success)
		throw new NeoError(
			"INVALID",
			"The token cannot edit DNS records in this zone",
		);
	for (const id of extra)
		await client
			.call("DELETE", `/zones/${zoneId}/dns_records/${id}`)
			.catch(() => undefined);
}

/** Deletes every A record named exactly `name` (a wildcard). Returns how many were removed. */
export async function deleteWildcardRecord(
	token: string,
	zoneId: string,
	name: string,
	opts: CloudflareOptions,
): Promise<number> {
	if (!WildcardName.safeParse(name).success)
		throw new NeoError("INVALID", "That is not a wildcard name");
	if (!/^[a-f0-9]{16,64}$/.test(zoneId))
		throw new NeoError("INVALID", "That is not a Cloudflare zone");
	const client = new Client(token, opts);
	let removed = 0;
	for (const id of await wildcardRecords(client, zoneId, name)) {
		const gone = await client.call(
			"DELETE",
			`/zones/${zoneId}/dns_records/${id}`,
		);
		if (gone.result === undefined)
			throw new NeoError(
				"INVALID",
				"The token cannot edit DNS records in this zone",
			);
		removed++;
	}
	return removed;
}
