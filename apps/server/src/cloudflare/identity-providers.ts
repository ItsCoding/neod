import { NeoError } from "@neo/shared";
import type { AccessDeps } from "./access.js";
import { CloudflareError, pathId } from "./client.js";

// The calls about one login method (identity provider) of the Zero Trust account: list, read, add, replace, delete. Only
// neod's own login method is written (`app-login/public/cf-method.ts` decides which that is). Cloudflare's answers are read
// field by field and `client_secret` is never read at all.

export interface IdpEntry {
	id: string;
	name: string;
	type: string;
	/** Null: the entry has none, or one neod cannot read. */
	clientId: string | null;
	authUrl: string | null;
	tokenUrl: string | null;
	certsUrl: string | null;
	pkce: boolean;
	scopes: string[];
	claims: string[];
	emailClaim: string | null;
	readOnly: boolean;
	/** The names of settings neod does not send, which a write of neod's therefore drops. Never their values. */
	added: string[];
}

/**
 * What neod sends. PUT replaces the entry. Cloudflare's OpenID Connect guide says that a left-out `client_secret` is kept;
 * neod sends it all the same, so that what is there is what it meant.
 */
export interface IdpBody {
	name: string;
	type: "oidc";
	config: {
		client_id: string;
		client_secret: string;
		auth_url: string;
		token_url: string;
		certs_url: string;
		pkce_enabled: true;
		scopes: string[];
		claims: string[];
		email_claim_name: string;
	};
}

/** The largest page Cloudflare gives. A full one may have more behind it. */
const PAGE = 1000;

const base = (d: AccessDeps) => {
	d.guard.assertAccount(d.accountId);
	return `/accounts/${pathId(d.accountId)}/access/identity_providers`;
};

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const texts = (v: unknown): string[] =>
	Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

const unclear = () =>
	new NeoError(
		"UNAVAILABLE",
		"Cloudflare gave an answer about its login methods that neod does not understand.",
	);

/** The settings of an OpenID Connect entry neod sends, and `redirect_url`, which is Cloudflare's own and no setting. */
const OURS = new Set([
	"client_id",
	"client_secret",
	"auth_url",
	"token_url",
	"certs_url",
	"pkce_enabled",
	"scopes",
	"claims",
	"email_claim_name",
	"redirect_url",
]);

/** Whether somebody set it: Cloudflare may answer for a setting nobody switched on. */
const isSet = (v: unknown): boolean => {
	if (v === undefined || v === null || v === false || v === "") return false;
	if (Array.isArray(v)) return v.length > 0;
	if (typeof v !== "object") return true;
	return (
		Object.keys(v).length > 0 && (v as { enabled?: unknown }).enabled !== false
	);
};

const addedTo = (
	item: Record<string, unknown>,
	config: Record<string, unknown>,
): string[] =>
	[
		...(isSet(item.scim_config) ? ["SCIM"] : []),
		...Object.keys(config)
			.filter((key) => !OURS.has(key) && isSet(config[key]))
			// a name is Cloudflare's text: only one that reads like a setting's goes on
			.map((key) => (/^\w{1,40}$/.test(key) ? key : "another setting")),
	].sort();

function read(raw: unknown): IdpEntry {
	if (typeof raw !== "object" || raw === null) throw unclear();
	const item = raw as Record<string, unknown>;
	const id = text(item.id);
	const type = text(item.type);
	if (!id || !type) throw unclear();
	const config = (
		typeof item.config === "object" && item.config !== null ? item.config : {}
	) as Record<string, unknown>;
	return {
		id,
		type,
		name: text(item.name) ?? "",
		clientId: text(config.client_id),
		authUrl: text(config.auth_url),
		tokenUrl: text(config.token_url),
		certsUrl: text(config.certs_url),
		pkce: config.pkce_enabled === true,
		scopes: texts(config.scopes),
		claims: texts(config.claims),
		emailClaim: text(config.email_claim_name),
		readOnly: item.read_only === true,
		added: addedTo(item, config),
	};
}

/** One login method; null when Cloudflare has none with this id. */
export async function getEntry(
	d: AccessDeps,
	id: string,
): Promise<IdpEntry | null> {
	try {
		return read(await d.client.call("GET", `${base(d)}/${pathId(id)}`));
	} catch (error) {
		if (error instanceof CloudflareError && error.status === 404) return null;
		throw error;
	}
}

/**
 * Every login method of the account, all of them or an error: what neod does next depends on what is NOT there. An
 * OpenID Connect entry the list gives no app ID for is read on its own.
 */
export async function listEntries(d: AccessDeps): Promise<IdpEntry[]> {
	const got = await d.client.call<unknown>("GET", base(d), {
		query: { per_page: String(PAGE) },
	});
	if (!Array.isArray(got) || got.length >= PAGE) throw unclear();
	const entries: IdpEntry[] = [];
	for (const item of got) {
		const entry = read(item);
		if (entry.type !== "oidc" || entry.clientId !== null) {
			entries.push(entry);
			continue;
		}
		const whole = await getEntry(d, entry.id);
		if (whole) entries.push(whole);
	}
	return entries;
}

/** The new entry's id; null when the answer has none, so that the caller looks. */
export async function createEntry(
	d: AccessDeps,
	body: IdpBody,
): Promise<string | null> {
	const made = await d.client.call<{ id?: unknown } | null>("POST", base(d), {
		body,
	});
	return text(made?.id) || null;
}

export async function replaceEntry(
	d: AccessDeps,
	id: string,
	body: IdpBody,
): Promise<void> {
	await d.client.call("PUT", `${base(d)}/${pathId(id)}`, { body });
}

export async function deleteEntry(d: AccessDeps, id: string): Promise<void> {
	await d.client.call("DELETE", `${base(d)}/${pathId(id)}`);
}
