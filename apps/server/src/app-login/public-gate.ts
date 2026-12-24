import type { IncomingHttpHeaders } from "node:http";
import {
	AccessPolicy,
	DEFAULT_LOGIN_POLICY,
	type GatewayRoute,
	type RouteUpstream,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { AccessIdentity, JwtVerifier } from "../cloudflare/access-jwt.js";
import { JwtError } from "../cloudflare/access-jwt.js";
import type { Db } from "../db/open.js";
import { publicHostname } from "../db/schema.js";
import { LEADS_TO_HEADER, publicLeadsTo } from "../gateway/leads-to.js";
import { createRefusalAudit } from "../terminal/ws.js";
import type { GateAnswer } from "./gate.js";
import { headersOf } from "./identity.js";
import type { PassKeys } from "./keys.js";
import { type Page, publicPage, renderPage } from "./pages.js";
import { PASS_HEADER, signPass } from "./pass.js";
import {
	publicAudience,
	publicName,
	publicRouteId,
	targetOf,
} from "./public-names.js";
import { publicPerson } from "./public-person.js";
import { identityHeld } from "./settings.js";

// The check of a public address behind Cloudflare Access (`GET /check/public`): Caddy asks before every request. It
// answers 204 with the headers the app is to get, or a page that refuses. Every doubt refuses.

export interface PublicGateDeps {
	db: Db;
	clock: () => number;
	passKeys: PassKeys;
	/** The running version, for the link to its source on the pages. */
	version?: string;
	routes: () => GatewayRoute[];
	/** The sign-in host: the issuer of a pass, at home and at a public address alike. */
	loginHost: () => string | null;
	/** Where a public name leads now (`publicUpstream`); null: it is not to be served. */
	upstreamOf: (row: typeof publicHostname.$inferSelect) => RouteUpstream | null;
	/** What a pass of Cloudflare for this name is checked against (`CloudflareService.accessFor`). */
	accessFor: (
		hostnameId: string,
	) => Promise<{ aud: string; verifier: JwtVerifier } | null>;
}

export interface PublicCheckRequest {
	headers: IncomingHttpHeaders;
	/** The public name, as Caddy wrote it. */
	host: string;
	/** The client's address, as Caddy wrote it. */
	ip: string;
}

export interface PublicGate {
	check(request: PublicCheckRequest): Promise<GateAnswer>;
}

export function createPublicGate(deps: PublicGateDeps): PublicGate {
	const refusals = createRefusalAudit(deps.db, deps.clock, "app-login");
	const unsigned = new Map<string, number>();

	const refuse = (
		host: string,
		page: Page,
		reason: string,
		ip: string,
		hostnameId?: string,
	): GateAnswer => {
		try {
			refusals(reason, ip, hostnameId);
		} catch {
			// a full disk changes nothing: the request is refused
		}
		return {
			status: page.status,
			headers: { "content-type": "text/html; charset=utf-8" },
			body: renderPage(page, { host, version: deps.version }),
		};
	};

	/** The app was opened without the pass: at most one line a minute for each app, and never a refusal. */
	const passMissing = (audience: string, ip: string) => {
		const now = deps.clock();
		if (now - (unsigned.get(audience) ?? -60_000) < 60_000) return;
		unsigned.set(audience, now);
		try {
			writeAudit(deps.db, now, {
				action: "app-login.pass-missing",
				target: audience,
				ip,
			});
		} catch {
			// as above
		}
	};

	/** The enabled name behind Access that a stack or a machine has at this host. */
	const nameAt = (host: string) => {
		const row = deps.db
			.select()
			.from(publicHostname)
			.where(
				and(
					eq(publicHostname.hostname, host),
					eq(publicHostname.enabled, true),
				),
			)
			.get();
		if (!row || (row.kind !== "stack" && row.kind !== "machine")) return null;
		const access = AccessPolicy.safeParse(row.access);
		return access.success && access.data.mode === "access" ? row : null;
	};

	return {
		async check({ headers, host, ip }) {
			const row = nameAt(host);
			if (!row)
				return refuse(host, publicPage("closed", host), "public-unknown", ip);
			const no = (kind: Parameters<typeof publicPage>[0], reason: string) =>
				refuse(host, publicPage(kind, host), reason, ip, row.id);
			// The route that asks says what it was built for. A route built for anything but what is at this host now lets
			// nobody in: nobody is named to whatever it leads to.
			const upstream = deps.upstreamOf(row);
			const says = headers[LEADS_TO_HEADER.toLowerCase()];
			if (
				!upstream ||
				says !==
					publicLeadsTo(publicRouteId(deps.db, deps.routes(), row), upstream)
			)
				return no("not-loaded", "public-not-loaded");
			const found = await deps.accessFor(row.id);
			if (!found) return no("unchecked", "public-unready");
			// only the header Cloudflare adds; a cookie a browser holds is not taken
			const token = headers["cf-access-jwt-assertion"];
			if (typeof token !== "string" || token === "")
				return no("unchecked", "public-pass-missing");
			let identity: AccessIdentity;
			try {
				identity = await found.verifier.verify(token, found.aud);
			} catch (error) {
				const code = error instanceof JwtError ? error.code : "invalid";
				return no("unchecked", `public-pass-${code}`);
			}
			if (identity.type !== "app")
				return no("unchecked", "public-pass-wrong_type");

			const who = identity.email ? publicPerson(deps.db, identity.email) : null;
			if (who?.kind === "blocked") return no("blocked", "public-blocked");
			const answer: Record<string, string> = {
				"cf-access-jwt-assertion": token,
				...(identity.email && who
					? { "cf-access-authenticated-user-email": identity.email }
					: {}),
			};
			const name = publicName(deps.db, row.id);
			if (!name.tellApp) return { status: 204, headers: answer };

			// told: an app may take a request without a name for its owner's, so nobody is passed on nameless
			if (!who) return no("nobody", "public-nobody");
			const owner =
				row.kind === "stack"
					? ({ kind: "stack", id: row.stackId ?? "" } as const)
					: ({ kind: "machine", uuid: row.machineId ?? "" } as const);
			const held = identityHeld(deps.db, owner, {
				policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
				portsConfirmed: name.confirmedTarget === targetOf(row),
			});
			if (held) return no("held", "public-held");

			Object.assign(answer, headersOf(who.person));
			const audience = publicAudience(deps.db, deps.routes(), row);
			try {
				const key = await deps.passKeys.signing();
				const login = deps.loginHost();
				if (!key || !login || !audience) throw new Error("no pass");
				answer[PASS_HEADER.toLowerCase()] = await signPass(key, {
					person: who.person,
					issuer: `https://${login}`,
					audience,
					now: deps.clock(),
				});
			} catch {
				passMissing(audience ?? row.id, ip);
			}
			return { status: 204, headers: answer };
		},
	};
}
