import type { IncomingHttpHeaders } from "node:http";
import fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { headerLimit } from "../header-limit.js";
import { mayOpen } from "./guest-access.js";
import { guestNetwork, registerGuestRoutes, sendPage } from "./guest-host.js";
import { GUEST_COOKIE } from "./guest-sessions.js";
import { KEYS_PATH } from "./keys.js";
import {
	askPage,
	expiredPage,
	networkPage,
	noAccessPage,
	notSharedPage,
	PAGE_HEADERS,
	type Page,
	passkeyPage,
} from "./pages.js";
import { pendingCookie, TOKEN } from "./pending.js";
import {
	clearCookie,
	cookieOf,
	HOP_COOKIE,
	header,
	isPageView,
	one,
	setCookie,
	WAY_COOKIE,
} from "./request.js";
import type { AppLoginState, AppSignIn } from "./state.js";

/** `X-Neo-Listener` as Caddy writes it on the sign-in host's route. */
export const APP_LOGIN_LISTENER = "app-login";

const HOP_MAX_AGE_S = 10 * 60;
const WAY_MAX_AGE_S = 180 * 24 * 60 * 60;

const redirect = (reply: FastifyReply, location: string, cookies: string[]) =>
	reply
		.code(303)
		.header("location", location)
		.header("set-cookie", cookies)
		.send();

/**
 * The sign-in host, `login.<zone>`: an application of its own on a Unix socket of its own, with `/start`, `/continue`,
 * `/back`, the public keys of the pass and the pages of guests (`guest-host.ts`), and nothing else. Nothing of the panel is
 * registered here. It keeps no sign-in of the owner: whoever the owner is, is asked at the panel every time. A guest's
 * sign-in is this host's own.
 */
export async function createSignInApp(
	state: AppLoginState,
): Promise<FastifyInstance> {
	const app = fastify({
		logger: false,
		exposeHeadRoutes: false,
		...headerLimit([WAY_COOKIE, GUEST_COOKIE]),
	});

	const send = (reply: FastifyReply, page: Page) =>
		sendPage(reply, page, state.version);

	app.addHook("onRequest", async (request, reply) => {
		if (request.headers["x-neo-listener"] !== APP_LOGIN_LISTENER)
			return reply.code(403).send("Forbidden");
		if (request.headers.host !== state.loginHost())
			return reply.code(421).send("Misdirected request");
	});

	app.addHook("onSend", async (_request, reply, payload) => {
		// a page with the guests' script has set its own policy
		const policy = reply.getHeader("content-security-policy");
		reply.headers(PAGE_HEADERS);
		if (policy !== undefined) reply.header("content-security-policy", policy);
		return payload;
	});

	/** The pending sign-in of the app that `?app=` names, with its address; null: the reply is a page already. */
	const pendingOf = (query: unknown) => {
		const id = one(query, "app");
		const signIn = TOKEN.test(id) ? state.appSignIns.get(id) : null;
		const found = signIn ? state.stillThere(signIn) : null;
		return signIn && found ? { id, signIn, ...found } : null;
	};

	const toPanel = (
		reply: FastifyReply,
		id: string,
		signIn: AppSignIn,
		headers: IncomingHttpHeaders,
	) => {
		const hop = state.hops.create(
			signIn.host,
			{ state: id },
			header(headers, "x-forwarded-for") ?? "",
		);
		return redirect(
			reply,
			`https://${state.panelHost()}/app-login/confirm?hop=${hop.id}`,
			[
				setCookie(pendingCookie(HOP_COOKIE, hop.id), hop.secret, HOP_MAX_AGE_S),
				setCookie(WAY_COOKIE, "owner", WAY_MAX_AGE_S),
			],
		);
	};

	// Only a navigation gets an answer: a picture or a script of another page can make this browser hold nothing.
	const page = (
		url: string,
		answer: (
			query: unknown,
			headers: Parameters<typeof cookieOf>[0],
			reply: FastifyReply,
		) => unknown,
	) =>
		app.get(url, async (request, reply) => {
			if (!isPageView(request.method, request.headers))
				return reply.code(403).send("Forbidden");
			return answer(request.query, request.headers, reply);
		});

	page("/start", (query, headers, reply) => {
		const found = pendingOf(query);
		if (!found) return send(reply, expiredPage(null, null));
		const { id, signIn, client, route } = found;
		const on = `/continue?app=${id}`;
		const ip = header(headers, "x-forwarded-for");
		const network = state.network(headers, ip);
		const passkey = guestNetwork(network) && state.anyGuestPasskey();
		const ask = () =>
			send(reply, askPage(client.name, signIn.host, on, passkey));
		const moved = () =>
			send(reply, networkPage(client.name, signIn.host, on, passkey));
		// "Not the owner?" on the panel: forget which way this browser used and ask again
		if (one(query, "choose") === "1") {
			reply.header("set-cookie", clearCookie(WAY_COOKIE));
			return ask();
		}
		const guest = state.guestSessions.of(headers.cookie);
		if (guest) {
			if (guest.network !== network) return moved();
			if (!mayOpen(state.db, guest.personId, route.owner)) {
				state.refuse("not-shared", ip ?? "unknown", client.id);
				const email = state.guests.get(guest.personId)?.email;
				return send(reply, notSharedPage(client.name, on, email));
			}
			const code = state.appCodes.issue({
				state: id,
				network,
				who: {
					holder: "guest",
					sessionId: guest.id,
					personId: guest.personId,
				},
			});
			return redirect(
				reply,
				`https://${signIn.host}/.well-known/neo-login/callback?state=${id}&code=${code}`,
				[],
			);
		}
		if (signIn.moved) return moved();
		return cookieOf(headers, WAY_COOKIE) === "owner"
			? toPanel(reply, id, signIn, headers)
			: ask();
	});

	page("/continue", (query, headers, reply) => {
		const found = pendingOf(query);
		return found
			? toPanel(reply, found.id, found.signIn, headers)
			: send(reply, expiredPage(null, null));
	});

	page("/back", (query, headers, reply) => {
		const ip = header(headers, "x-forwarded-for");
		const from = ip ?? "unknown";
		const hopId = one(query, "hop");
		const hop = TOKEN.test(hopId) ? state.hops.get(hopId) : null;
		if (!hop) return send(reply, expiredPage(null, null));
		const cookie = pendingCookie(HOP_COOKIE, hopId);
		const own = state.hops.heldBy(hopId, cookieOf(headers, cookie));
		// Used up whatever happens next: an address shown in another browser is worth nothing afterwards.
		const value = state.hopCodes.redeem(one(query, "code"));
		state.hops.delete(hopId);
		const signIn = state.appSignIns.get(hop.state);
		if (own) reply.header("set-cookie", clearCookie(cookie));
		const again = signIn ? `https://${signIn.host}/` : null;
		const fail = (why: string) => {
			state.refuse(why, from, signIn?.clientId);
			return send(reply, expiredPage(null, again));
		};
		if (!own) return fail("other-browser");
		if (!value || value.hop !== hopId) return fail("bad-code");
		if (!signIn) return fail("unknown-state");
		const found = state.stillThere(signIn);
		if (!found) return fail("address-changed");
		const { client } = found;
		if (state.network(headers, ip) !== value.network)
			return send(
				reply,
				networkPage(client.name, signIn.host, `/continue?app=${hop.state}`),
			);
		if (!state.isLive(value.sessionId)) return fail("session-ended");
		if (
			client.policy.require === "passkey" &&
			!state.passkeyProven(value.sessionId)
		)
			return send(
				reply,
				passkeyPage(client.name, signIn.host, `https://${state.panelHost()}/`),
			);
		if (!state.ownerIsActive())
			return send(
				reply,
				noAccessPage(client.name, { email: null, apps: null, out: null }),
			);
		const code = state.appCodes.issue({
			state: hop.state,
			network: value.network,
			who: { holder: "owner", sessionId: value.sessionId },
		});
		return redirect(
			reply,
			`https://${signIn.host}/.well-known/neo-login/callback?state=${hop.state}&code=${code}`,
			own ? [clearCookie(cookie)] : [],
		);
	});

	// What an app checks the pass with: public keys, for whoever asks. An app fetches it, so no navigation is asked for.
	app.get(KEYS_PATH, async (_request, reply) => {
		// so that a fetch before the first sign-in finds a key already
		await state.passKeys.signing();
		return reply.type("application/json").send(state.passKeys.published());
	});

	registerGuestRoutes(app, state);

	app.setNotFoundHandler((_request, reply) =>
		send(reply, {
			status: 404,
			title: "Not found",
			lines: ["neod has nothing at this address."],
		}),
	);
	app.setErrorHandler((error: { statusCode?: number }, _request, reply) => {
		const status = error.statusCode ?? 500;
		return reply
			.code(status >= 400 && status < 500 ? status : 400)
			.send("Refused");
	});
	return app;
}
