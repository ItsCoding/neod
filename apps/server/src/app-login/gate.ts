import type { IncomingHttpHeaders } from "node:http";
import type { Network } from "@neo/shared";
import type { CheckResult } from "../desktop/grants.js";
import { SVC_COOKIE } from "../gateway/caddy-config.js";
import { LEADS_TO_HEADER, leadsTo } from "../gateway/leads-to.js";
import { otherNeodsOf } from "../gateway/other-neod.js";
import type { LoginClient } from "./clients.js";
import { mayOpen } from "./guest-access.js";
import { headersOf, type PassPerson, personOf } from "./identity.js";
import {
	expiredPage,
	framePage,
	guestSignedOutPage,
	heldPage,
	loopPage,
	noAccessPage,
	notLoadedPage,
	notOpenedPage,
	oldBrowserPage,
	type Page,
	passkeyPage,
	renderPage,
	signedOutPage,
	signOutPage,
} from "./pages.js";
import { PASS_HEADER, signPass } from "./pass.js";
import { pendingCookie, TOKEN } from "./pending.js";
import { behindAccess } from "./public-rules.js";
import {
	BINDING_COOKIE,
	clearCookie,
	cookieOf,
	header,
	isInFrame,
	isOpenPath,
	isPageView,
	one,
	ROUND_COOKIE,
	returnPath,
	setCookie,
} from "./request.js";
import { identityHeld } from "./settings.js";
import type { AppLoginState } from "./state.js";

// The app's side of signing in, behind neod's service-auth listener (`desktop/listener.ts`): the decision for every
// request of a `login` address, and the two addresses of its host, `/.well-known/neo-login/{callback,logout}`.

export interface GateRequest {
	headers: IncomingHttpHeaders;
	/** The app's host, as Caddy wrote it. */
	host: string;
	/** The client's address, as Caddy wrote it. */
	ip: string;
}

export interface CheckRequest extends GateRequest {
	method: string;
	/** Path and query as they will reach the app. */
	uri: string;
	upgrade: boolean;
}

export interface GateAnswer {
	status: number;
	headers: Record<string, string | string[]>;
	body?: string;
	/** A page that may show inside any frame: it holds one link and nothing else. */
	anyFrame?: boolean;
}

/** Refused inside a frame: the listener answers with its page that asks the neod desktop for a ticket. */
export interface FrameRefusal {
	frame: true;
	reason: string;
	clearCookie: boolean;
}

export interface LoginGate {
	/** Null: not a `login` address, the caller decides as for any other. */
	check(request: CheckRequest): Promise<GateAnswer | FrameRefusal | null>;
	/** Null: no `login` address at this host. */
	callback(request: GateRequest, query: unknown): GateAnswer | null;
	logout(request: GateRequest): GateAnswer | null;
}

/**
 * Whether a page of another site is behind the request: it asks by itself (not by going there), or changes something with
 * a foreign `Origin`. Being at home lets nobody in that way. A client that sends neither header is not such a page.
 */
function fromAnotherSite({ method, headers, upgrade, host }: CheckRequest) {
	const site = header(headers, "sec-fetch-site");
	if (
		(site === "cross-site" || site === "same-site") &&
		header(headers, "sec-fetch-mode") !== "navigate"
	)
		return true;
	const reads = ["GET", "HEAD", "OPTIONS"].includes(method) && !upgrade;
	const origin = header(headers, "origin");
	return !reads && origin !== undefined && origin !== `https://${host}`;
}

const MAX_ROUNDS = 2;
const BINDING_MAX_AGE_S = 10 * 60;
const ROUND_MAX_AGE_S = 60;
const SIGN_IN_AGAIN = "Sign in to neod again: reload the page.";

const text = (
	status: number,
	body: string,
	cookies: string[] = [],
): GateAnswer => ({
	status,
	headers: {
		"content-type": "text/plain; charset=utf-8",
		...(cookies.length > 0 ? { "set-cookie": cookies } : {}),
	},
	body,
});

const redirect = (
	status: 302 | 303,
	location: string,
	cookies: string[],
): GateAnswer => ({
	status,
	headers: { location, "set-cookie": cookies },
});

export function createGate(state: AppLoginState): LoginGate {
	const panel = () => `https://${state.panelHost() ?? ""}/`;

	/** A page as the app's host answers it: its footer names that host. */
	const pageAt =
		(host: string) =>
		(p: Page, cookies: string[] = []): GateAnswer => ({
			status: p.status,
			headers: {
				"content-type": "text/html; charset=utf-8",
				...(cookies.length > 0 ? { "set-cookie": cookies } : {}),
			},
			body: renderPage(p, { host, version: state.version }),
		});

	/** The rules of the address on top of the grant's own. */
	const ruleBroken = (
		result: Extract<CheckResult, { ok: true }>,
		client: LoginClient,
	): string | null => {
		const grant = result.grant;
		if (!grant) return "no-grant";
		if (grant.kind === "login" && grant.clientId !== client.id)
			return "other-client";
		// a guest signs in with a passkey and no other way, so only the owner is asked how: the sign-in, or the OK they gave
		// the Assistant
		if (
			client.policy.require === "passkey" &&
			((grant.holder === "owner" && !state.passkeyProven(grant.sessionId)) ||
				(grant.holder === "assistant" &&
					!state.assistantProven(grant.sessionId)))
		)
			return "passkey-needed";
		return null;
	};

	/** What the rules of an address let through without any sign-in, for anybody. */
	const openToAll = (
		request: CheckRequest,
		{ policy }: LoginClient,
		network: Network,
	): boolean =>
		(policy.skipLan &&
			!policy.tellApp &&
			network === "lan" &&
			!fromAnotherSite(request)) ||
		isOpenPath(policy.openPaths, request.uri);

	/** For a guest who was not given this app: their own page, and the end of this one app's sign-in. */
	const notTheirs = (app: string, host: string, personId: string): Page => {
		const login = state.loginHost();
		return noAccessPage(app, {
			email: state.guests.get(personId)?.email ?? null,
			apps: login ? `https://${login}/` : null,
			out: `https://${host}/.well-known/neo-login/logout`,
		});
	};

	const allow = (identity: Record<string, string> = {}): GateAnswer => ({
		status: 204,
		headers: identity,
	});

	/**
	 * The headers and the pass. Everything about who gets in is decided before this; a pass that cannot be signed is left
	 * out and never closes the app.
	 */
	const told = async (
		person: PassPerson,
		client: LoginClient,
		ip: string,
	): Promise<Record<string, string>> => {
		const headers = headersOf(person);
		try {
			const key = await state.passKeys.signing();
			const login = state.loginHost();
			if (key && login) {
				const pass = await signPass(key, {
					person,
					issuer: `https://${login}`,
					audience: client.id,
					now: state.clock(),
				});
				return { ...headers, [PASS_HEADER.toLowerCase()]: pass };
			}
		} catch {
			// the same as no key
		}
		state.passMissing(client.id, ip);
		return headers;
	};

	return {
		async check(request) {
			const address = state.addressAt(request.host);
			if (!address) return null;
			const { client, route } = address;
			const { headers } = request;
			const page = pageAt(request.host);
			if (!client) return text(403, "Refused by neod");
			const neod = otherNeodsOf(state.db, [route]).get(route.id);
			// The route that asks says what it was built for. A route built for anything but what is at this host now lets
			// nobody in, on whatever path and from whatever network.
			if (
				header(headers, LEADS_TO_HEADER.toLowerCase()) !==
				leadsTo(client.id, route, neod)
			) {
				state.refuse("not-loaded", request.ip, client.id);
				return page(notLoadedPage(client.name, request.host));
			}
			const network = state.network(headers, request.ip);
			const result = state.grants.check({
				cookie: header(headers, "cookie"),
				host: request.host,
				method: request.method,
				origin: header(headers, "origin"),
				secFetchSite: header(headers, "sec-fetch-site"),
				secFetchMode: header(headers, "sec-fetch-mode"),
				upgrade: request.upgrade,
				network,
			});

			let reason: string;
			if (result.ok) {
				const broken = ruleBroken(result, client);
				const grant = result.grant;
				if (broken === null && grant) {
					// asked at every request, whether or not the app is told who it is
					if (
						grant.holder === "guest" &&
						!(grant.personId && mayOpen(state.db, grant.personId, route.owner))
					) {
						if (openToAll(request, client, network)) return allow();
						state.refuse("not-shared", request.ip, client.id);
						// no redirect, and the grant stays: given the app again, it opens without a new sign-in
						return isPageView(request.method, headers)
							? page(notTheirs(client.name, request.host, grant.personId ?? ""))
							: text(403, "Refused by neod");
					}
					// another neod is told no name, whatever the rules say (`gateway/other-neod.ts`)
					if (!client.policy.tellApp || neod !== undefined) return allow();
					const person = grant.personId
						? personOf(state.db, grant.personId, grant.holder)
						: null;
					if (!person) return text(403, "Refused by neod");
					// an app that is reached past neod too could be told anything by anybody: whoever signed in hears why
					const held = identityHeld(state.db, route.owner, client);
					// an open path passes anyway, so there it passes without the name
					if (held && isOpenPath(client.policy.openPaths, request.uri))
						return allow();
					if (held) {
						state.refuse("identity-held", request.ip, client.id);
						// which ports are open is the owner's business
						return page(
							grant.holder === "owner"
								? heldPage(client.name, request.host, held, route.owner.kind)
								: notOpenedPage(client.name, request.host),
						);
					}
					return allow(await told(person, client, request.ip));
				}
				reason = broken ?? "no-grant";
			} else reason = result.reason;

			// What needs no sign-in passes, and nobody is named.
			if (openToAll(request, client, network)) return allow();

			const clear = !result.ok && result.clearCookie;
			const dead = clear ? [clearCookie(SVC_COOKIE)] : [];
			if (reason.startsWith("fetch-metadata") || reason === "bad-request")
				return text(403, "Refused by neod");
			if (isInFrame(headers)) {
				// a frame of another site never gets the cookie, so no ticket would help there: a link leads out of it
				if (!result.ok && header(headers, "sec-fetch-site") === "cross-site")
					return {
						...page(
							framePage(
								client.name,
								`https://${request.host}${returnPath(request.uri)}`,
							),
						),
						anyFrame: true,
					};
				// a new ticket would not help where the passkey is what is missing: the frame says so and asks for none
				if (reason === "passkey-needed")
					return page({
						...passkeyPage(client.name, request.host, panel()),
						// the panel does not open inside its own frame
						actions: [],
						bare: true,
					});
				return { frame: true, reason, clearCookie: clear };
			}
			if (!isPageView(request.method, headers))
				return text(401, SIGN_IN_AGAIN, dead);
			// without fetch metadata every request is refused once signed in, so it is said before a sign-in, not after
			if (
				!header(headers, "sec-fetch-site") &&
				!header(headers, "sec-fetch-mode")
			)
				return page(oldBrowserPage(client.name, request.host));
			if (reason === "passkey-needed")
				return page(passkeyPage(client.name, request.host, panel()));

			const login = state.loginHost();
			if (!login) return text(401, SIGN_IN_AGAIN, dead);
			const counted = Number(cookieOf(headers, ROUND_COOKIE) ?? 0);
			const rounds = Number.isInteger(counted) && counted > 0 ? counted : 0;
			if (rounds >= MAX_ROUNDS) {
				state.refuse("too-many-rounds", request.ip, client.id);
				return page(loopPage(client.name, request.host), dead);
			}
			const signIn = state.appSignIns.create(
				request.host,
				{
					host: request.host,
					routeId: route.id,
					clientId: client.id,
					returnTo: returnPath(request.uri),
					rounds,
					moved: reason === "other-network",
				},
				request.ip,
			);
			return redirect(302, `https://${login}/start?app=${signIn.id}`, [
				...dead,
				setCookie(
					pendingCookie(BINDING_COOKIE, signIn.id),
					signIn.secret,
					BINDING_MAX_AGE_S,
				),
			]);
		},

		callback(request, query) {
			const address = state.addressAt(request.host);
			if (!address) return null;
			const { headers, host, ip } = request;
			const page = pageAt(host);
			if (!isPageView("GET", headers)) return text(401, SIGN_IN_AGAIN);
			const id = one(query, "state");
			const code = one(query, "code");
			const front = `https://${host}/`;
			const signIn = TOKEN.test(id) ? state.appSignIns.get(id) : null;
			if (!signIn) {
				state.refuse("unknown-state", ip, address.client?.id);
				return page(expiredPage(address.client?.name ?? null, front));
			}
			const cookie = pendingCookie(BINDING_COOKIE, id);
			const own =
				signIn.host === host &&
				state.appSignIns.heldBy(id, cookieOf(headers, cookie));
			// Used up whatever happens next: an address shown in another browser is worth nothing afterwards.
			const value = state.appCodes.redeem(code);
			state.appSignIns.delete(id);
			const fail = (why: string, link: string) => {
				state.refuse(why, ip, signIn.clientId);
				return page(
					expiredPage(address.client?.name ?? null, link),
					own ? [clearCookie(cookie)] : [],
				);
			};
			if (!own) return fail("other-browser", front);
			const again = `https://${host}${signIn.returnTo}`;
			if (!value || value.state !== id) return fail("bad-code", again);
			const found = state.stillThere(signIn);
			if (!found) return fail("address-changed", again);
			if (state.network(headers, ip) !== value.network)
				return fail("other-network", again);
			// who the code was made for is in the code: a guest is never taken for the owner
			const { who } = value;
			let personId: string;
			let sessionEndsAt: number;
			if (who.holder === "owner") {
				if (!state.isLive(who.sessionId)) return fail("session-ended", again);
				if (
					found.client.policy.require === "passkey" &&
					!state.passkeyProven(who.sessionId)
				)
					return page(passkeyPage(found.client.name, host, panel()));
				const owner = state.ownerPerson();
				if (!owner) return fail("no-person", again);
				personId = owner;
				sessionEndsAt = state.sessionEnds(who.sessionId) ?? 0;
			} else {
				if (!state.guestSessions.live(who.sessionId))
					return fail("session-ended", again);
				if (!mayOpen(state.db, who.personId, found.route.owner))
					return page(
						notTheirs(found.client.name, host, who.personId),
						own ? [clearCookie(cookie)] : [],
					);
				personId = who.personId;
				sessionEndsAt = state.guestSessionEnds(who.sessionId) ?? 0;
			}
			const result = state.grants.issueLogin({
				holder: who.holder,
				personId,
				sessionId: who.sessionId,
				sessionEndsAt,
				routeId: found.route.id,
				clientId: found.client.id,
				network: value.network,
			});
			if (!result.ok) return fail(result.reason, again);
			state.signedIn(found.client.id, ip);
			return redirect(303, signIn.returnTo, [
				setCookie(SVC_COOKIE, result.grant, result.maxAgeS),
				clearCookie(cookie),
				setCookie(ROUND_COOKIE, String(signIn.rounds + 1), ROUND_MAX_AGE_S),
			]);
		},

		logout(request) {
			const address = state.addressAt(request.host);
			if (!address) return null;
			// a navigation only: a picture or a script of another page signs nobody out
			if (!isPageView("GET", request.headers))
				return text(403, "Refused by neod");
			const name = address.client?.name ?? "the app";
			const page = pageAt(request.host);
			// a link somewhere else signs nobody out either: it leads to a page that asks
			const site = header(request.headers, "sec-fetch-site");
			if (site !== undefined && site !== "same-origin" && site !== "none")
				return page(signOutPage(name, request.host));
			const grant = cookieOf(request.headers, SVC_COOKIE);
			const holder =
				grant === null ? null : state.grants.revoke(grant, request.host);
			const login = state.loginHost();
			const access = behindAccess(state.db);
			return page(
				holder === "guest" && login
					? guestSignedOutPage(name, request.host, login, access)
					: signedOutPage(name, request.host, null, access),
				[clearCookie(SVC_COOKIE), clearCookie(ROUND_COOKIE)],
			);
		},
	};
}
