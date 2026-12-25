import {
	type AccessPolicy,
	type IdentityProvider,
	identityProviderLabel,
	NeoError,
} from "@neo/shared";
import { type CloudflareClient, CloudflareError, pathId } from "./client.js";
import type { Guard } from "./guard.js";

// Cloudflare Access: one self-hosted application per protected public hostname, one allow policy with the owner's e-mail
// addresses, and the identity providers the owner allows for it (any provider of the Zero Trust account: One-time PIN,
// Entra ID, OIDC, ...). The e-mail allow-list stays the only rule: a provider decides how somebody proves an address, not
// who may pass. A hostname is never public for a moment it should not be, so the service creates the application first;
// this file only knows the API.
// (the workspace/group model is gone: neo's applications are named `neo:<hostname>` and identified by the id the
// database stores; a same-domain application that is not neo's is a conflict and never touched).

export const APP_PREFIX = "neo:";
/**
 * The name of the one allow policy neod keeps on each of its applications. It stays "neo allow" although the project is now
 * called neod: applications that are already published through Cloudflare Access hold a policy of this name, found by it
 * on every sync. A new name would leave the old policy (and the e-mail addresses in it) beside a second one, and an address
 * removed in neod could still sign in.
 */
export const POLICY_NAME = "neo allow";

export const SESSION_DURATIONS = ["30m", "6h", "24h", "7d", "30d"] as const;
export type SessionDuration = (typeof SESSION_DURATIONS)[number];

export interface AccessDeps {
	client: CloudflareClient;
	guard: Guard;
	accountId: string;
}

export interface AppInfo {
	id: string;
	aud: string;
	name: string;
	domain: string;
	type?: string;
	session_duration?: string;
	self_hosted_domains?: string[];
	destinations?: Array<{ type?: string; uri?: string }>;
	allowed_idps?: string[];
	auto_redirect_to_identity?: boolean;
}

/** How an application's destination covers a host name. */
export interface Coverage {
	/** The destination as Cloudflare holds it (lower-cased, scheme removed). */
	pattern: string;
	/** The host alone, no wildcard, no path: the application is for exactly this name. */
	exact: boolean;
	/** The destination has a path (`host/api`): it takes over that part of the name. */
	path: boolean;
	wildcard: boolean;
}

/** Every destination of an application: `domain`, `self_hosted_domains` and the public `destinations[].uri`. */
export function appPatterns(app: AppInfo): string[] {
	const out: string[] = [];
	const add = (v: unknown) => {
		if (typeof v === "string" && v.trim() !== "" && v.length <= 500)
			out.push(
				v
					.trim()
					.toLowerCase()
					.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""),
			);
	};
	add(app.domain);
	if (Array.isArray(app.self_hosted_domains))
		for (const d of app.self_hosted_domains) add(d);
	if (Array.isArray(app.destinations))
		for (const d of app.destinations)
			if (
				typeof d === "object" &&
				d !== null &&
				(d.type === undefined || d.type === "public")
			)
				add(d.uri);
	return out;
}

const MAX_STARS = 8;

/**
 * Whether a destination's host part covers `host`. Cloudflare's rule (Access > Application paths): a `*` in a host stands for
 * the characters of ONE subdomain level, never a dot, so `*.example.com` covers `a.example.com` but neither `example.com` nor
 * `a.b.example.com`. A pattern with an absurd number of stars is not worth interpreting: it counts as covering (fail closed,
 * it is reported) and no regular expression is built for it.
 */
function hostMatches(pattern: string, host: string): boolean {
	if (!pattern.includes("*")) return pattern === host;
	const parts = pattern.split("*");
	if (parts.length - 1 > MAX_STARS) return true;
	return new RegExp(
		`^${parts.map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^.]*")}$`,
	).test(host);
}

/**
 * Whether (and how) the application's destinations cover `host`: the host itself, the host with a path, or a wildcard
 * (`*.base`, `*.sub.base`, `host*`). The best match wins (exact before the rest); null when none covers it.
 */
export function coverage(app: AppInfo, host: string): Coverage | null {
	let best: Coverage | null = null;
	for (const pattern of appPatterns(app)) {
		const slash = pattern.indexOf("/");
		const hostPart = slash < 0 ? pattern : pattern.slice(0, slash);
		const rest = slash < 0 ? "" : pattern.slice(slash + 1);
		const wildcard = hostPart.includes("*");
		// `name/*` is the whole name (Cloudflare: an empty path or a wildcard path covers the apex and every path).
		const path = rest !== "" && rest !== "*";
		if (!hostMatches(hostPart, host)) continue;
		const found: Coverage = {
			pattern,
			exact: !wildcard && !path,
			path,
			wildcard,
		};
		if (!best || (found.exact && !best.exact)) best = found;
	}
	return best;
}

export interface PolicyInfo {
	id: string;
	name: string;
	decision: string;
	include: unknown[];
	exclude?: unknown[];
	require?: unknown[];
}

const base = (d: AccessDeps) => `/accounts/${pathId(d.accountId)}/access`;

/** The Zero Trust team's auth domain (`<team>.cloudflareaccess.com`). */
export async function organization(
	d: AccessDeps,
): Promise<{ authDomain: string }> {
	d.guard.assertAccount(d.accountId);
	const org = await d.client.call<{ auth_domain?: string } | null>(
		"GET",
		`${base(d)}/organizations`,
	);
	const authDomain = org?.auth_domain;
	if (typeof authDomain !== "string" || authDomain === "")
		throw new NeoError(
			"UNAVAILABLE",
			"There is no Zero Trust team on this account yet",
		);
	return { authDomain };
}

// Control characters (newlines in an audit line), C1 controls and bidirectional marks/overrides (a name that reads
// backwards or hides text).
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]+/g;

/** Reads what Cloudflare lists as identity providers: id, name and type only, whatever else (config) the entry carries. */
export function parseIdentityProviders(raw: unknown): IdentityProvider[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const out: IdentityProvider[] = [];
	for (const item of raw) {
		if (typeof item !== "object" || item === null) continue;
		const { id, name, type } = item as Record<string, unknown>;
		if (typeof id !== "string" || id === "" || id.length > 100) continue;
		if (seen.has(id)) continue;
		seen.add(id);
		const kind =
			typeof type === "string" && type !== "" ? type.slice(0, 60) : "unknown";
		const clean =
			typeof name === "string" ? name.replace(CONTROL, " ").trim() : "";
		const title =
			clean !== "" ? clean.slice(0, 200) : identityProviderLabel(kind);
		out.push({ id, name: title, type: kind });
	}
	return out.sort(
		(a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
	);
}

/**
 * The identity providers of the Zero Trust account, live. Needs "Access: Organizations, Identity Providers, and Groups: Read".
 * Cloudflare answers this list in one page for an account of this size; if it ever paged, a provider beyond the first page
 * would count as gone, which fails closed (a name cannot be saved), never open.
 */
export async function listIdentityProviders(
	d: AccessDeps,
): Promise<IdentityProvider[]> {
	d.guard.assertAccount(d.accountId);
	const raw = await d.client.call<unknown>(
		"GET",
		`${base(d)}/identity_providers`,
	);
	return parseIdentityProviders(raw);
}

const ONE_TIME_PIN = "onetimepin";

/** What the default list is when the owner never chose one: the One-time PIN, if it is the account's only provider. */
export function legacyDefault(
	live: readonly IdentityProvider[],
): string[] | null {
	const only = live.length === 1 ? live[0] : undefined;
	return only?.type === ONE_TIME_PIN ? [only.id] : null;
}

/**
 * The login methods an application may use: the name's own selection, else the default list, else (nothing chosen yet,
 * One-time PIN is the only provider) the One-time PIN. Checked against the providers that exist now; it never widens to
 * "every provider" and never substitutes another one. Fails when nothing is chosen or a chosen provider is gone.
 */
export function effectiveIdpIds(input: {
	live: readonly IdentityProvider[];
	selected?: readonly string[] | undefined;
	defaults: readonly string[] | null;
	known?: readonly IdentityProvider[] | null | undefined;
}): string[] {
	const { live } = input;
	const wanted =
		input.selected && input.selected.length > 0
			? input.selected
			: (input.defaults ?? legacyDefault(live));
	if (!wanted || wanted.length === 0) {
		if (live.length === 0)
			throw new NeoError(
				"UNAVAILABLE",
				"Cloudflare Zero Trust has no login methods yet. Add one in the Cloudflare dashboard under Zero Trust > Settings > Authentication > Login methods.",
			);
		throw new NeoError(
			"INVALID",
			"No login method is chosen for Cloudflare Access. Choose at least one in Settings > Cloudflare.",
		);
	}
	const ids = [...new Set(wanted)];
	const exists = new Set(live.map((p) => p.id));
	const gone = ids.filter((id) => !exists.has(id));
	if (gone.length > 0) {
		const names = gone.map((id) => {
			const was = input.known?.find((p) => p.id === id);
			return was ? `${was.name} (${id})` : id;
		});
		throw new NeoError(
			"UNAVAILABLE",
			`These login methods no longer exist in Cloudflare Zero Trust: ${names.join(", ")}. Choose others in Settings > Cloudflare.`,
		);
	}
	return ids;
}

/** Whether the application's login methods differ from `idpIds` (an empty list on Cloudflare's side means every provider). */
export async function appIdpDrift(
	d: AccessDeps,
	id: string,
	idpIds: readonly string[],
): Promise<boolean> {
	d.guard.assertAccount(d.accountId);
	const app = await d.client
		.call<AppInfo>("GET", `${base(d)}/apps/${pathId(id)}`)
		.catch((error: unknown) => {
			if (error instanceof CloudflareError && error.status === 404)
				return undefined;
			throw error;
		});
	if (!app) return true;
	const have = [...new Set(app.allowed_idps ?? [])].sort();
	const want = [...new Set(idpIds)].sort();
	return (
		JSON.stringify(have) !== JSON.stringify(want) ||
		(app.auto_redirect_to_identity === true) !== (want.length === 1)
	);
}

/** The lower-cased, sorted, de-duplicated e-mail addresses neo's allow policy carries. */
export const normalizedEmails = (emails: readonly string[]): string[] =>
	[...new Set(emails.map((e) => e.trim().toLowerCase()))].sort();

function includeFor(emails: readonly string[]): unknown[] {
	return [...new Set(emails.map((e) => e.trim().toLowerCase()))]
		.sort()
		.map((email) => ({ email: { email } }));
}

const sameInclude = (a: unknown[], b: unknown[]) =>
	JSON.stringify(a) === JSON.stringify(b);

export interface EnsureApp {
	id: string;
	aud: string;
}

/**
 * The application for one hostname with its policy. `existingId` is the id the database holds (the only proof of
 * ownership); without it an application for the domain is adopted only when it carries neo's name prefix.
 */
export async function ensureApp(
	d: AccessDeps,
	hostname: string,
	policy: AccessPolicy,
	opts: {
		sessionDuration: SessionDuration;
		/** The login methods, already checked against the live list (`effectiveIdpIds`). */
		idpIds: readonly string[];
		existingId?: string | null;
	},
): Promise<EnsureApp> {
	d.guard.assertAccount(d.accountId);
	if (policy.mode !== "access")
		throw new NeoError(
			"INVALID",
			"A public hostname without Access needs no application",
		);
	// An empty list means "every provider" to Cloudflare: never send it.
	const idpIds = [...new Set(opts.idpIds)];
	if (idpIds.length === 0)
		throw new NeoError("INVALID", "Choose at least one login method");
	const emails = includeFor(policy.emails);
	const name = `${APP_PREFIX}${hostname}`;
	let app: AppInfo | undefined;
	if (opts.existingId) {
		app = await d.client
			.call<AppInfo>("GET", `${base(d)}/apps/${pathId(opts.existingId)}`)
			.catch(() => undefined);
	}
	if (!app) {
		const same = (
			await d.client.call<AppInfo[]>("GET", `${base(d)}/apps`, {
				query: { domain: hostname },
			})
		).filter((a) => a.domain === hostname);
		const ours = same.find((a) => a.name.startsWith(APP_PREFIX));
		if (same.length > 0 && !ours)
			throw new NeoError(
				"CONFLICT",
				`An Access application for ${hostname} already exists and is not neod's`,
			);
		app = ours;
	}
	const body = {
		name,
		domain: hostname,
		type: "self_hosted",
		session_duration: opts.sessionDuration,
		allowed_idps: idpIds,
		// One provider: go straight to it. Several: Cloudflare shows its chooser.
		auto_redirect_to_identity: idpIds.length === 1,
		app_launcher_visible: false,
	};
	app = app
		? await d.client.call<AppInfo>("PUT", `${base(d)}/apps/${pathId(app.id)}`, {
				body,
			})
		: await d.client.call<AppInfo>("POST", `${base(d)}/apps`, { body });
	await ensurePolicy(d, app.id, emails);
	return { id: app.id, aud: app.aud };
}

async function ensurePolicy(
	d: AccessDeps,
	appId: string,
	include: unknown[],
): Promise<void> {
	const path = `${base(d)}/apps/${pathId(appId)}/policies`;
	const policies = await d.client.call<PolicyInfo[]>("GET", path);
	const mine = policies.find((p) => p.name === POLICY_NAME);
	const body = { name: POLICY_NAME, decision: "allow", include };
	if (!mine) {
		await d.client.call("POST", path, { body });
		return;
	}
	if (mine.decision !== "allow" || !sameInclude(mine.include, include))
		await d.client.call("PUT", `${path}/${pathId(mine.id)}`, { body });
}

export async function removeApp(d: AccessDeps, id: string): Promise<void> {
	d.guard.assertAccount(d.accountId);
	// Only an application with neo's name is deleted, whatever id the database holds.
	const app = await d.client
		.call<AppInfo>("GET", `${base(d)}/apps/${pathId(id)}`)
		.catch(() => undefined);
	if (!app) return;
	if (!app.name.startsWith(APP_PREFIX))
		throw new NeoError("FORBIDDEN", "That Access application is not neod's");
	await d.client.call("DELETE", `${base(d)}/apps/${pathId(id)}`);
}

/**
 * The application with this id when it is neo's (its name has neo's prefix); undefined when it is gone. One that is not
 * neo's is refused: a repair never rewrites somebody else's application, whatever id the database holds.
 */
export async function ownApp(
	d: AccessDeps,
	id: string,
): Promise<AppInfo | undefined> {
	d.guard.assertAccount(d.accountId);
	const app = await d.client
		.call<AppInfo>("GET", `${base(d)}/apps/${pathId(id)}`)
		.catch((error: unknown) => {
			if (error instanceof CloudflareError && error.status === 404)
				return undefined;
			throw error;
		});
	if (app && !app.name.startsWith(APP_PREFIX))
		throw new NeoError("FORBIDDEN", "That Access application is not neod's");
	return app;
}

const APPS_PAGE = 100;

/** Every Access application of the account, a page at a time (read-only; the health report compares them with the names). */
export async function listApps(d: AccessDeps): Promise<AppInfo[]> {
	return (await readApps(d)).apps;
}

/** As `listApps`, and says whether these are all of them: an answer that reads short or odd does not count as complete. */
export async function readApps(
	d: AccessDeps,
): Promise<{ apps: AppInfo[]; complete: boolean }> {
	d.guard.assertAccount(d.accountId);
	const seen = new Map<string, AppInfo>();
	let complete = false;
	let skipped = false;
	for (let page = 1; page <= 20; page++) {
		const got = await d.client.call<unknown>("GET", `${base(d)}/apps`, {
			query: { per_page: String(APPS_PAGE), page: String(page) },
		});
		const items = Array.isArray(got) ? got : [];
		const before = seen.size;
		for (const item of items) {
			const a = (
				typeof item === "object" && item !== null ? item : {}
			) as Partial<AppInfo>;
			if (typeof a.id !== "string" || a.id === "") {
				skipped = true;
				continue;
			}
			seen.set(a.id, {
				...a,
				id: a.id,
				aud: typeof a.aud === "string" ? a.aud : "",
				name: typeof a.name === "string" ? a.name : "",
				domain: typeof a.domain === "string" ? a.domain : "",
			});
		}
		// A short page is the last one; a page that adds nothing new means the server ignores `page`.
		if (items.length < APPS_PAGE) complete = Array.isArray(got) && !skipped;
		if (items.length < APPS_PAGE || seen.size === before) break;
	}
	return { apps: [...seen.values()], complete };
}

/** The policies of one application (read-only). */
export async function listPolicies(
	d: AccessDeps,
	appId: string,
): Promise<PolicyInfo[]> {
	d.guard.assertAccount(d.accountId);
	const got = await d.client.call<unknown>(
		"GET",
		`${base(d)}/apps/${pathId(appId)}/policies`,
	);
	return (Array.isArray(got) ? got : []).flatMap((item) => {
		if (typeof item !== "object" || item === null) return [];
		const p = item as Partial<PolicyInfo>;
		if (typeof p.id !== "string") return [];
		return [
			{
				...p,
				id: p.id,
				name: typeof p.name === "string" ? p.name : "",
				decision: typeof p.decision === "string" ? p.decision : "",
				include: Array.isArray(p.include) ? p.include : [],
			},
		];
	});
}

/** The audience tag of an application: the value its JWTs carry in `aud`. */
export async function appAud(d: AccessDeps, id: string): Promise<string> {
	d.guard.assertAccount(d.accountId);
	const app = await d.client.call<AppInfo>(
		"GET",
		`${base(d)}/apps/${pathId(id)}`,
	);
	return app.aud;
}
