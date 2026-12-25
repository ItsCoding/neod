import type {
	AccessPolicy,
	HealthCode,
	HealthFinding,
	HealthFix,
	HealthSeverity,
	IdentityProvider,
} from "@neo/shared";
import * as access from "./access.js";
import * as dns from "./dns.js";
import type { Guard } from "./guard.js";
import { type RequiredScope, SCOPE_LABEL } from "./settings.js";
import * as tunnel from "./tunnel.js";

// The health report's judgment, as one pure function: it gets what was read from Cloudflare (and what neo holds) and
// returns the findings. Nothing here calls Cloudflare, writes, or throws on odd data: a name, a target or a policy rule
// from Cloudflare is untrusted text (it is cleaned and cut before it goes into a sentence), and a read that did not
// happen is a finding ("cannot check X"), never a silent pass. Collecting the facts is the service's job (`report.ts`).

/** One read of Cloudflare: its answer, or why there is none (a missing permission is told apart from a failure). */
export type Read<T> =
	| { ok: true; value: T }
	| { ok: false; why: "scope"; scope: RequiredScope }
	| { ok: false; why: "failed" };

export interface RowFacts {
	id: string;
	hostname: string;
	kind: string;
	enabled: boolean;
	dnsState: string;
	policy: AccessPolicy;
	accessAppId: string | null;
	lastCheck: {
		ok: boolean;
		status: number | null;
		ms: number | null;
		error: string | null;
	} | null;
}

export interface HealthInput {
	guard: Guard;
	/** The token is alive (the last probe said so). Without it nothing else is judged. */
	tokenValid: boolean;
	tunnelId: string;
	caddyPort: number;
	rows: RowFacts[];
	/** The names neo wants in the tunnel's ingress (lower-case): enabled rows whose record is neo's and that are guarded. */
	routed: readonly string[];
	teamDomain: string | null;
	sessionDuration: string;
	/** The owner's default login methods; null = never chosen. */
	defaultIds: readonly string[] | null;
	/** The providers as last seen: only to name one that has vanished. */
	knownIdps: readonly IdentityProvider[] | null;
	dns: Read<{
		/** The records found for each row's name, by lower-case name. */
		byHost: ReadonlyMap<string, dns.DnsRecord[]>;
		/** The records in the zone that carry neo's tag. */
		tagged: dns.DnsRecord[];
	}>;
	access: Read<{
		apps: access.AppInfo[];
		/** The policies of each application neo looked at (neo's own and the ones its rows point at). */
		policies: ReadonlyMap<string, access.PolicyInfo[]>;
	}>;
	idps: Read<IdentityProvider[]>;
	tunnel: Read<tunnel.TunnelConnections>;
	ingress: Read<tunnel.IngressEntry[]>;
}

// Control characters, C1 controls and bidirectional marks: a name that reads backwards or breaks a line.
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]+/g;

/** Text from Cloudflare, made safe for a sentence: no control characters, cut to `max`. */
export function clean(text: unknown, max = 80): string {
	const s = typeof text === "string" ? text.replace(CONTROL, " ").trim() : "";
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const cut = (s: string, max: number) =>
	s.length > max ? `${s.slice(0, max - 1)}…` : s;

const AREA_LABEL = {
	dns: "the DNS records",
	access: "the Access applications",
	idps: "the login methods",
	tunnel: "the tunnel",
} as const;
type Area = keyof typeof AREA_LABEL;

/** A list for a sentence: the first few, then "and N more". */
function list(items: readonly string[], shown = 3): string {
	const head = items.slice(0, shown).join(", ");
	return items.length > shown
		? `${head} and ${items.length - shown} more`
		: head;
}

/** What a record points at, for a sentence: type and target for the kinds whose target is not a secret. */
export function describeRecord(r: dns.DnsRecord): string {
	const type = clean(r.type, 12) || "record";
	return ["A", "AAAA", "CNAME"].includes(r.type)
		? `${type} ${clean(r.content, 80)}`
		: type;
}

type Rule = { kind: string; value: string | null };

/** One include rule of an Access policy: its kind and, for the kinds whose value is plain, the value. */
function ruleOf(raw: unknown): Rule {
	if (typeof raw !== "object" || raw === null)
		return { kind: "?", value: null };
	const [kind, body] = Object.entries(raw)[0] ?? ["?", null];
	const b = (typeof body === "object" && body !== null ? body : {}) as Record<
		string,
		unknown
	>;
	if (kind === "email" && typeof b.email === "string")
		return { kind, value: b.email.trim().toLowerCase() };
	if (kind === "email_domain" && typeof b.domain === "string")
		return { kind, value: clean(b.domain, 80) };
	return { kind: clean(kind, 40) || "?", value: null };
}

const RULE_WORDS: Record<string, string> = {
	everyone: "everyone",
	any_valid_service_token: "any valid service token",
	email_domain: "a whole e-mail domain",
	email_list: "an e-mail list",
	ip: "an IP range",
	ip_list: "an IP list",
	group: "an Access group",
	service_token: "a service token",
	certificate: "any valid certificate",
	geo: "a country",
	login_method: "a login method",
	github: "a GitHub organisation",
	saml: "a SAML attribute",
	oidc: "an OIDC claim",
	okta: "an Okta group",
	azureAD: "an Entra ID group",
};

const ruleWords = (r: Rule): string =>
	r.kind === "email_domain" && r.value
		? `everybody at ${r.value}`
		: (RULE_WORDS[r.kind] ?? `a rule of kind ${r.kind}`);

/** Why a policy lets people in beyond a list of e-mail addresses (empty: it does not). Never prints an address. */
function opening(p: access.PolicyInfo): string[] {
	if (p.decision === "bypass") return ["bypass: no login at all"];
	if (p.decision === "non_identity")
		return ["service-token access without a login"];
	if (p.decision !== "allow") return [];
	return p.include
		.map(ruleOf)
		.filter((r) => r.kind !== "email" || !r.value)
		.map(ruleWords);
}

/** A foreign application's policies in a few words, for the sentence that names it (decisions and rule kinds only). */
function policyWords(
	policies: readonly access.PolicyInfo[] | undefined,
): string {
	if (!policies) return "its policy could not be read";
	if (policies.length === 0) return "it has no policy";
	const open = [...new Set(policies.flatMap(opening))];
	return open.length > 0
		? `it lets in ${list(open, 3)}`
		: "it allows listed e-mail addresses only";
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
	JSON.stringify([...new Set(a)].sort()) ===
	JSON.stringify([...new Set(b)].sort());

/** Decisions that let a visitor in without the owner's list. */
const LETS_IN = new Set(["allow", "bypass", "non_identity"]);

/** The one finding of a token Cloudflare no longer accepts (nothing else can be checked then). */
export function tokenInvalidFinding(): HealthFinding {
	return {
		id: "token.invalid||",
		code: "token.invalid",
		severity: "error",
		hostnameId: null,
		hostname: null,
		title: "The Cloudflare token is not valid",
		message:
			"Cloudflare does not accept the saved token any more, so nothing else can be checked and no change to the public names can be made.",
		action:
			"Create a new token in Cloudflare and paste it in Settings > Cloudflare.",
		fix: null,
	};
}

export function evaluate(i: HealthInput): HealthFinding[] {
	const out: HealthFinding[] = [];
	const push = (
		code: HealthCode,
		severity: HealthSeverity,
		where: {
			row?: RowFacts | undefined;
			name?: string | undefined;
			key?: string | undefined;
		},
		text: { title: string; message: string; action: string },
		fix: HealthFix | null = null,
		outside?: HealthFinding["outside"],
	) => {
		const hostname = where.row?.hostname ?? where.name ?? null;
		out.push({
			id: cut(`${code}|${hostname ?? ""}|${where.key ?? ""}`, 300),
			code,
			severity,
			hostnameId: where.row?.id ?? null,
			hostname: hostname === null ? null : cut(hostname, 300),
			title: cut(text.title, 120),
			message: cut(text.message, 500),
			action: cut(text.action, 400),
			fix: where.row || fix === "resync-ingress" ? fix : null,
			...(outside ? { outside } : {}),
		});
	};

	if (!i.tokenValid) return [tokenInvalidFinding()];

	// ---- reads that did not happen ----
	const unread = (area: Area, r: Read<unknown>) => {
		if (r.ok) return;
		if (r.why === "scope")
			push(
				"scope.missing",
				"warn",
				{ key: r.scope },
				{
					title: `Cannot check ${AREA_LABEL[area]}`,
					message: `Cannot check ${AREA_LABEL[area]}: the token lacks the permission "${SCOPE_LABEL[r.scope]}".`,
					action:
						"Add that permission to the token in Cloudflare, then press Re-check.",
				},
			);
		else
			push(
				"check.failed",
				"warn",
				{ key: area },
				{
					title: `Could not check ${AREA_LABEL[area]}`,
					message: `Cloudflare did not answer when neod asked about ${AREA_LABEL[area]}.`,
					action:
						"neod asks again at the next sync. Press Re-check to try now.",
				},
			);
	};
	unread("dns", i.dns);
	unread("access", i.access);
	unread("idps", i.idps);
	unread("tunnel", i.tunnel);
	// The tunnel's two reads share an area and often a permission: one finding per cause.
	unread("tunnel", i.ingress);
	dedupeUnread(out);

	const enabled = i.rows.filter((r) => r.enabled);

	// ---- login methods ----
	const live = i.idps.ok ? i.idps.value : null;
	const idpName = (id: string) => {
		const was = i.knownIdps?.find((p) => p.id === id);
		return was ? clean(was.name, 60) : "an unknown login method";
	};
	const wantsLogin = enabled.filter((r) => r.policy.mode === "access");
	if (live && i.teamDomain) {
		const gone = (i.defaultIds ?? []).filter(
			(id) => !live.some((p) => p.id === id),
		);
		if (gone.length > 0)
			push(
				"idp.gone",
				"error",
				{ key: "default" },
				{
					title: "A default login method no longer exists",
					message: `These login methods are chosen as the default but no longer exist in Cloudflare Zero Trust: ${list(gone.map(idpName))}. Names that follow the default list cannot be created or updated.`,
					action:
						"Choose other login methods in Settings > Cloudflare > Login methods.",
				},
			);
		for (const row of wantsLogin) {
			const own = row.policy.mode === "access" ? row.policy.idpIds : undefined;
			const missing = (own ?? []).filter(
				(id) => !live.some((p) => p.id === id),
			);
			if (missing.length > 0)
				push(
					"idp.gone",
					"error",
					{ row },
					{
						title: "A login method of this name no longer exists",
						message: `${row.hostname} accepts login methods that no longer exist in Cloudflare Zero Trust: ${list(missing.map(idpName))}.`,
						action: "Edit the name and choose its login methods again.",
					},
				);
		}
		const following = wantsLogin.filter(
			(r) => r.policy.mode === "access" && !r.policy.idpIds?.length,
		);
		const effectiveDefault = i.defaultIds ?? access.legacyDefault(live) ?? [];
		if (following.length > 0 && effectiveDefault.length === 0)
			push(
				"idp.none-chosen",
				"error",
				{},
				{
					title: "No login method is chosen",
					message:
						live.length === 0
							? `Cloudflare Zero Trust has no login methods yet, but ${list(following.map((r) => r.hostname))} need one.`
							: `No default login method is chosen, but ${list(following.map((r) => r.hostname))} follow the default list.`,
					action:
						live.length === 0
							? "Add a login method in the Cloudflare dashboard (Zero Trust > Settings > Authentication), then choose it in Settings > Cloudflare."
							: "Choose at least one in Settings > Cloudflare > Login methods.",
				},
			);
	}

	// ---- tunnel ----
	if (i.tunnel.ok) {
		const conn = i.tunnel.value;
		if (conn.connections === 0)
			push(
				"tunnel.down",
				i.routed.length > 0 ? "error" : "warn",
				{},
				{
					title: "The tunnel is not connected",
					message:
						i.routed.length > 0
							? "cloudflared has no connection to Cloudflare, so the public names cannot be reached."
							: "cloudflared has no connection to Cloudflare.",
					action:
						"Open the cloudflared logs and restart the tunnel; check this host's internet connection.",
				},
			);
		else if (conn.state === "degraded")
			push(
				"tunnel.degraded",
				"warn",
				{},
				{
					title: "The tunnel runs on one connection",
					message: `cloudflared has ${conn.connections} connection to Cloudflare; it normally opens four. The public names work but have no spare path.`,
					action: "Restart the tunnel if it stays like this.",
				},
			);
	}
	if (i.ingress.ok) {
		const owned = i.routed;
		const expected = tunnel.hashIngress(
			tunnel.desiredIngress(owned, i.caddyPort),
		);
		const drift = tunnel.detectDrift(i.ingress.value, expected, owned);
		for (const hostname of drift.missing) {
			const row = i.rows.find((r) => r.hostname.toLowerCase() === hostname);
			push(
				"ingress.row-missing",
				"error",
				{ row, name: hostname },
				{
					title: "The tunnel has no route for this name",
					message: `The tunnel's ingress list has no rule for ${hostname}, so visitors get a 404 from Cloudflare.`,
					action: "Press Fix to put neod's ingress list into the tunnel again.",
				},
				"resync-ingress",
			);
		}
		if (drift.unexpected.length > 0)
			push(
				"ingress.unexpected",
				"warn",
				{},
				{
					title: "The tunnel routes names neod does not manage",
					message: `The tunnel's ingress list has rules neod did not put there: ${list(drift.unexpected.map((h) => clean(h, 80)))}. neod replaces them at the next sync.`,
					action:
						"If you added them on purpose, move them to another tunnel: this tunnel belongs to neod. Press Fix to replace the list now.",
				},
				"resync-ingress",
			);
		else if (drift.drifted && drift.missing.length === 0)
			push(
				"ingress.differs",
				"warn",
				{},
				{
					title: "The tunnel's ingress list differs from neod's",
					message:
						"The rules in the tunnel are not in the order or form neod wants (a changed service, the order or the catch-all).",
					action: "Press Fix to put neod's ingress list into the tunnel again.",
				},
				"resync-ingress",
			);
	}

	// ---- the names, one by one ----
	const accessRead = i.access.ok ? i.access.value : null;
	const dnsRead = i.dns.ok ? i.dns.value : null;
	const apps = accessRead?.apps ?? [];
	for (const row of i.rows) {
		const host = row.hostname.toLowerCase();
		let foreignApp = false;

		// Access
		if (accessRead && row.enabled) {
			const onName = apps.filter((a) => access.coverage(a, host)?.exact);
			const foreign = onName.filter(
				(a) => !a.name.startsWith(access.APP_PREFIX),
			);
			if (row.policy.mode === "public") {
				if (onName.length > 0)
					push(
						"access.public-guarded",
						"info",
						{ row },
						{
							title: "A public name is still guarded by Access",
							message: `${row.hostname} is set to public, but the Access application "${clean(onName[0]?.name)}" still guards it: visitors have to sign in.`,
							action:
								"Switch the name to Access if that is what you want, or delete the application in Cloudflare Zero Trust to make it open.",
						},
					);
			} else {
				for (const a of foreign.slice(0, 3)) {
					foreignApp = true;
					push(
						"access.foreign-app",
						"error",
						{ row, key: a.id },
						{
							title: "A foreign Access application guards this name",
							message: `An Access application that is not neod's guards ${row.hostname}: "${clean(a.name)}" (id ${clean(a.id, 40)}, domain ${clean(a.domain, 80)}); ${policyWords(accessRead.policies.get(a.id))}. Visitors log in through it, not through neod's policy, and neod never changes it.`,
							action:
								"Delete or rename that application in Cloudflare Zero Trust (Access > Applications), then press Re-check. neod creates its own by itself. Until then the name is not routed.",
						},
					);
				}
				// Applications that are not neo's and cover only a part of the name or many names: a path (`name/api`), a
				// wildcard (`*.base`), a destination list. The most specific application wins in Cloudflare, so for that part
				// neo's policy may not apply at all.
				// The harmless ones are dropped first, the errors come before the warnings, and only then is the list cut: a few
				// harmless wildcards must never hide a path-scoped bypass application behind them.
				const covering = apps
					.flatMap((a) => {
						if (a.name.startsWith(access.APP_PREFIX)) return [];
						const c = access.coverage(a, host);
						if (!c || c.exact) return [];
						const policies = accessRead.policies.get(a.id);
						const open = policies
							? policies.flatMap(opening).length > 0
							: false;
						// A wildcard without a path that lets nobody extra in is the owner's wide rule; neo's exact application is more specific.
						if (policies && !open && !c.path) return [];
						// A policy that could not be read is not assumed harmless.
						return [{ a, c, policies, open, error: open || !policies }];
					})
					.sort((x, y) => Number(y.error) - Number(x.error));
				const SHOWN = 3;
				if (covering.length > SHOWN) {
					const rest = covering.slice(SHOWN);
					push(
						"access.foreign-scope",
						rest.some((x) => x.error) ? "error" : "warn",
						{ row, key: "more" },
						{
							title: `${rest.length} more foreign Access applications cover this name`,
							message: `${rest.length} more Access applications that are not neod's cover ${row.hostname}: ${list(rest.map((x) => `"${clean(x.a.name, 40)}"`))}.`,
							action:
								"Check them in Cloudflare Zero Trust (Access > Applications): narrow or remove what should not cover this name, then press Re-check.",
						},
					);
				}
				for (const { a, c, policies, open, error } of covering.slice(
					0,
					SHOWN,
				)) {
					push(
						"access.foreign-scope",
						error ? "error" : "warn",
						{ row, key: a.id },
						{
							title: open
								? "A foreign Access application opens part of this name"
								: "A foreign Access application covers part of this name",
							message: `The Access application "${clean(a.name)}" (id ${clean(a.id, 40)}), which is not neod's, covers ${row.hostname} through "${clean(c.pattern, 80)}"; ${policyWords(policies)}. Cloudflare applies the most specific application, so neod's policy may not apply to that part of the name.`,
							action:
								"Check it in Cloudflare Zero Trust (Access > Applications): narrow its destination or remove it if it should not cover this name, then press Re-check. neod never changes an application it did not create.",
						},
						null,
						// (a wildcard without a path loses to neo's exact application, so it covers nothing of the name)
						c.path
							? {
									what: cut(clean(c.pattern, 200), 200),
									signIn: !policies?.some((p) => p.decision === "bypass"),
								}
							: undefined,
					);
				}
				const byId = row.accessAppId
					? apps.find((a) => a.id === row.accessAppId)
					: undefined;
				const byName = onName.find((a) => a.name.startsWith(access.APP_PREFIX));
				const app = byId ?? byName;
				// A name in conflict is not in use: its application is made when the conflict is gone.
				const idle = row.dnsState === "conflict";
				if (!app) {
					if (!foreignApp && !idle)
						push(
							"access.app-missing",
							"error",
							{ row },
							{
								title: "The Access application is missing",
								message: `${row.hostname} should be behind Cloudflare Access, but its application does not exist. The name is not routed until it does.`,
								action:
									"Press Fix: neod creates its application again (nothing foreign is touched).",
							},
							"reconcile-name",
						);
				} else {
					if (!byId && !idle)
						push(
							"access.app-missing",
							"error",
							{ row, key: "unlinked" },
							{
								title: "The Access application is not linked",
								message: `${row.hostname} has a neod application in Cloudflare, but neod does not hold its id, so the name is not routed.`,
								action: "Press Fix to link it again.",
							},
							"reconcile-name",
						);
					if (app.domain.toLowerCase() !== host)
						push(
							"access.domain-differs",
							"error",
							{ row },
							{
								title: "The Access application guards another name",
								message: `neod's application for ${row.hostname} is set to guard "${clean(app.domain)}" instead, so ${row.hostname} is not protected by it.`,
								action: "Press Fix to set the application's name back.",
							},
							"repair-access",
						);
					judgePolicy(row, app);
				}
			}
		}

		// DNS
		if (dnsRead && row.enabled) {
			const found = dnsRead.byHost.get(host) ?? [];
			const seen = dns.classify(
				i.guard,
				found,
				i.tunnelId,
				dns.ownerComment(row.kind, row.id),
			);
			const stuck = row.dnsState === "conflict";
			if (seen.kind === "foreign") {
				const several = seen.records.length > 1;
				const ours = seen.records.some((r) => i.guard.owns(r));
				const what = list(seen.records.map(describeRecord), 3);
				push(
					several && ours ? "dns.duplicate" : "dns.conflict",
					"error",
					{ row },
					several && ours
						? {
								title: "The name has several DNS records",
								message: `${row.hostname} has more than one DNS record (${what}); one of them is neod's. neod will not guess which one to keep.`,
								action:
									"Delete the records that should not be there in Cloudflare, then press Re-check.",
							}
						: {
								title: "The name is taken by a foreign DNS record",
								message: `${row.hostname} already has a DNS record that neod did not create (${what}). neod leaves it alone, so the name is not routed.`,
								action:
									"Delete that record in Cloudflare if you do not need it (neod then takes the name by itself), or take it over from the Publishing tab of the stack or machine to point it at the tunnel.",
							},
				);
			} else if (seen.kind === "other-neo") {
				const tag = clean(seen.record.comment, 80);
				push(
					"dns.conflict",
					"error",
					{ row, key: "other-neo" },
					{
						title: "The name has a record of another neod",
						message: `${row.hostname} has a DNS record tagged "${tag}" by another row or another neod installation (${describeRecord(seen.record)}). It is not this name's record, so neod leaves it alone: two installations that share a zone would otherwise rewrite it forever.`,
						action:
							"If it is a leftover, delete it in Cloudflare (neod then takes the name by itself) or take it over from the Publishing tab of the stack or machine. If another neod uses the name, choose another name here.",
					},
				);
			} else if (
				stuck &&
				!foreignApp &&
				(accessRead || row.policy.mode === "public")
			) {
				push(
					"row.recoverable",
					"warn",
					{ row },
					{
						title: "The conflict is gone",
						message: `${row.hostname} is marked as a conflict, but nothing is in the way any more. neod picks the name up at the next sync.`,
						action: "Press Fix to pick it up now.",
					},
					"reconcile-name",
				);
			} else if (seen.kind === "missing") {
				if (!stuck)
					push(
						"dns.missing",
						"error",
						{ row },
						{
							title: "The DNS record is missing",
							message: `${row.hostname} has no DNS record, so it does not resolve.`,
							action: "Press Fix: neod creates the record again.",
						},
						"reconcile-name",
					);
			} else if (seen.kind === "wrong-target") {
				push(
					"dns.wrong-target",
					"error",
					{ row },
					{
						title: "The DNS record points somewhere else",
						message: `neod's record for ${row.hostname} points at ${clean(seen.record.content, 80)}, not at this tunnel.`,
						action: "Press Fix: neod points its own record back at the tunnel.",
					},
					"reconcile-name",
				);
			} else if (seen.kind === "not-proxied") {
				push(
					"dns.not-proxied",
					"error",
					{ row },
					{
						title: "The DNS record is not proxied",
						message: `neod's record for ${row.hostname} is DNS only (grey cloud). Cloudflare Access and the tunnel only work behind the proxy (orange cloud).`,
						action: "Press Fix: neod turns the proxy back on.",
					},
					"reconcile-name",
				);
			}
		}

		// The last test of the public URL
		if (row.enabled && row.lastCheck && !row.lastCheck.ok) {
			const c = row.lastCheck;
			push(
				"origin.unreachable",
				"warn",
				{ row },
				{
					title: "The last test of the URL failed",
					message: `The last test of https://${row.hostname}/ failed: ${
						c.error
							? clean(c.error, 100)
							: c.status !== null
								? `HTTP ${c.status}${c.ms !== null ? ` after ${c.ms} ms` : ""}`
								: "no answer"
					}.`,
					action:
						"Check that the stack or machine runs and that the service and port (for a machine's name, its port and scheme) are right. A machine's name is served only while the machine runs at the address it was saved with: save it again if the machine got another one. Then test the URL again.",
				},
			);
		}
	}

	// ---- objects neo tagged that have no name any more ----
	if (dnsRead) {
		const known = new Set(i.rows.map((r) => r.hostname.toLowerCase()));
		for (const r of dnsRead.tagged) {
			if (
				r.type !== "CNAME" ||
				!/^neo:(stack|machine|panel|hooks):/.test(r.comment ?? "") ||
				!r.content.endsWith(".cfargotunnel.com")
			)
				continue;
			if (known.has(r.name.toLowerCase())) continue;
			push(
				"dns.orphan",
				"warn",
				{ name: clean(r.name, 120), key: r.id },
				{
					title: "A DNS record of neod has no name",
					message: `The DNS record ${clean(r.name, 120)} carries neod's tag but neod holds no public name for it (for example after a restore).`,
					action:
						"If you do not use it, delete the record in Cloudflare. neod never deletes it by itself.",
				},
			);
		}
	}
	if (accessRead) {
		const hosts = new Set(i.rows.map((r) => r.hostname.toLowerCase()));
		const appIds = new Set(
			i.rows.flatMap((r) => (r.accessAppId ? [r.accessAppId] : [])),
		);
		for (const a of accessRead.apps) {
			if (!a.name.startsWith(access.APP_PREFIX)) continue;
			if (appIds.has(a.id) || hosts.has(a.domain.toLowerCase())) continue;
			push(
				"access.orphan-app",
				"warn",
				{ name: clean(a.domain, 120), key: a.id },
				{
					title: "An Access application of neod has no name",
					message: `The Access application "${clean(a.name)}" (id ${clean(a.id, 40)}) is neod's, but neod holds no public name for ${clean(a.domain, 120)}.`,
					action:
						"If you do not use it, delete it in Cloudflare Zero Trust. neod never deletes it by itself.",
				},
			);
		}
	}

	return out.slice(0, 300);

	/** Compares an application and its policies with what the row asks for. */
	function judgePolicy(row: RowFacts, app: access.AppInfo): void {
		if (row.policy.mode !== "access") return;
		const wantEmails = access.normalizedEmails(row.policy.emails);
		let wantIdps: string[] | null = null;
		if (live) {
			try {
				wantIdps = access.effectiveIdpIds({
					live,
					selected: row.policy.idpIds,
					defaults: i.defaultIds,
					known: i.knownIdps,
				});
			} catch {
				// a missing or vanished login method is reported by the login method findings
			}
		}
		const differs: string[] = [];
		if (
			app.session_duration !== undefined &&
			app.session_duration !== i.sessionDuration
		)
			differs.push("session duration");
		if (wantIdps) {
			if (!sameSet(app.allowed_idps ?? [], wantIdps))
				differs.push("login methods");
			if ((app.auto_redirect_to_identity === true) !== (wantIdps.length === 1))
				differs.push("automatic redirect to the login method");
		}

		const policies = accessRead?.policies.get(app.id) ?? [];
		const ours = policies.filter((p) => p.name === access.POLICY_NAME);
		const mine = ours[0];
		const others = [
			...ours.slice(1),
			...policies.filter((p) => p.name !== access.POLICY_NAME),
		].filter((p) => LETS_IN.has(p.decision));
		const tooOpen: string[] = [];
		let ownFault = false;
		if (!mine) differs.push("the allow policy");
		else {
			if (mine.decision !== "allow") {
				if (LETS_IN.has(mine.decision)) {
					tooOpen.push(`the policy decision is "${clean(mine.decision, 20)}"`);
					ownFault = true;
				} else differs.push("the policy decision");
			}
			const rules = mine.include.map(ruleOf);
			const emails = rules.flatMap((r) =>
				r.kind === "email" && r.value ? [r.value] : [],
			);
			const wide = rules.filter((r) => r.kind !== "email" || !r.value);
			for (const r of wide) tooOpen.push(ruleWords(r));
			const extra = emails.filter((e) => !wantEmails.includes(e));
			if (extra.length > 0) tooOpen.push(`the extra address ${list(extra, 2)}`);
			if (wide.length > 0 || extra.length > 0) ownFault = true;
			if (wantEmails.some((e) => !emails.includes(e)))
				differs.push("e-mail addresses");
		}
		for (const p of others)
			tooOpen.push(
				`another policy "${clean(p.name, 40)}" (${clean(p.decision, 20)}) also lets people in`,
			);

		if (tooOpen.length > 0)
			push(
				"access.policy-too-open",
				"error",
				{ row },
				{
					title: "The Access policy lets more people in",
					message: `The policy on ${row.hostname} lets more in than the list you set: ${list(tooOpen, 4)}. Anyone matching that can reach the stack.`,
					action:
						ownFault && others.length === 0
							? "Press Fix: neod sets its policy back to your list of e-mail addresses."
							: "Remove the extra rule or policy in Cloudflare Zero Trust (Access > Applications), then press Re-check. neod does not delete policies it did not create.",
				},
				ownFault && others.length === 0 ? "repair-access" : null,
				[mine, ...others].some((p) => p?.decision === "bypass")
					? { what: row.hostname, signIn: false }
					: undefined,
			);
		if (differs.length > 0)
			push(
				"access.policy-drift",
				"warn",
				{ row },
				{
					title: "The Access settings differ from neod's",
					message: `The Access application of ${row.hostname} differs from what neod set: ${list(differs, 4)}.`,
					action: "Press Fix: neod sets its own application back.",
				},
				"repair-access",
			);
	}
}

/** The same cause (one permission, one area) is told once. */
function dedupeUnread(out: HealthFinding[]): void {
	const seen = new Set<string>();
	for (let n = out.length - 1; n >= 0; n--) {
		const f = out[n];
		if (!f || (f.code !== "scope.missing" && f.code !== "check.failed"))
			continue;
		if (seen.has(f.id)) out.splice(n, 1);
		else seen.add(f.id);
	}
}
