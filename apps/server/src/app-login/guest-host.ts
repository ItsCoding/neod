import {
	type GatewayRoute,
	internalHost,
	NeoError,
	type Network,
} from "@neo/shared";
import type {
	AuthenticationResponseJSON,
	RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { writeAudit } from "../auth/audit.js";
import { RateLimiter } from "../auth/ratelimit.js";
import { clientOf } from "./clients.js";
import { accessOf } from "./guest-access.js";
import {
	gonePage,
	invitePage,
	ownPage,
	type PageApp,
	signInPage,
	signOutOfAllPage,
} from "./guest-pages.js";
import { GUEST_SCRIPT } from "./guest-script.js";
import {
	appSignIns,
	GUEST_COOKIE,
	GUEST_SESSION_MS,
} from "./guest-sessions.js";
import { type Page, renderPage } from "./pages.js";
import { Pending, pendingCookie, TOKEN } from "./pending.js";
import { behindAccess } from "./public-rules.js";
import {
	clearCookie,
	cookieOf,
	header,
	isPageView,
	one,
	setCookie,
	WAY_COOKIE,
} from "./request.js";
import type { AppLoginState } from "./state.js";
import { STYLE_SOURCE } from "./style.js";

// What a guest does on the sign-in host: accept an invitation, sign in with a passkey, look at their own page. Guests are
// people of their own with sessions of their own; nothing here reads or makes a sign-in of the owner. It works at home and
// over Tailscale only. Every change is a JSON post of the host's own page, so no page of another origin can make one.

/** The policy of a page with the guests' script: its own file and its own host, the one stylesheet, nothing else. */
export const GUEST_CSP = `default-src 'none'; script-src 'self'; connect-src 'self'; style-src ${STYLE_SOURCE}; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
/** A page with pictures of apps, which it carries itself: nothing is fetched for them. */
export const GUEST_PICTURES_CSP = `${GUEST_CSP}; img-src data:`;
export const GUEST_FAILURES = 10;
export const GUEST_BODY_LIMIT = 16 * 1024;

const CEREMONY_COOKIE = "__Host-neo_gcer";
const CEREMONY_MAX_AGE_S = 10 * 60;
const WAY_MAX_AGE_S = 180 * 24 * 60 * 60;
const STATUS: Partial<Record<NeoError["code"], number>> = {
	INVALID: 400,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	CONFLICT: 409,
	UNAVAILABLE: 503,
};

interface Ceremony {
	purpose: "register" | "signin";
	challenge: string;
	/** For a registration: the invitation it was started with. */
	inviteId?: string;
}

/** Guests sign in at home and over Tailscale only. */
export const guestNetwork = (network: Network): boolean =>
	network === "lan" || network === "tailscale";

export function sendPage(reply: FastifyReply, page: Page, version?: string) {
	if (page.passkey || page.script)
		reply.header(
			"content-security-policy",
			page.pictures ? GUEST_PICTURES_CSP : GUEST_CSP,
		);
	return reply
		.code(page.status)
		.type("text/html; charset=utf-8")
		.send(renderPage(page, { host: reply.request.headers.host, version }));
}

const AWAY: Page = {
	status: 403,
	title: "Not from here",
	mark: "ban",
	lines: ["Guests sign in from the home network or over Tailscale."],
};

/** When a passkey was last used, in the words of the guest's page. */
function lastUsed(at: number | null, now: number): string {
	if (at === null) return "Not used yet";
	const day = (time: number) => {
		const date = new Date(time);
		return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
	};
	const days = Math.round((day(now) - day(at)) / (24 * 60 * 60 * 1000));
	if (days <= 0) return "Last used today";
	return days === 1 ? "Last used yesterday" : `Last used ${days} days ago`;
}

const field = (body: unknown, name: string): unknown =>
	(body as Record<string, unknown> | null | undefined)?.[name];
const text = (body: unknown, name: string): string => {
	const value = field(body, name);
	return typeof value === "string" ? value : "";
};

export function registerGuestRoutes(
	app: FastifyInstance,
	state: AppLoginState,
): void {
	const failures = new RateLimiter(GUEST_FAILURES);
	const ceremonies = new Pending<Ceremony>(state.clock);
	app.removeContentTypeParser("text/plain");

	const ipOf = (request: FastifyRequest) =>
		header(request.headers, "x-forwarded-for") ?? "unknown";
	const networkOf = (request: FastifyRequest) =>
		state.network(request.headers, header(request.headers, "x-forwarded-for"));
	/** The guest's sign-in of this browser, on the network it was made on. */
	const signedIn = (request: FastifyRequest) => {
		const found = state.guestSessions.of(request.headers.cookie);
		return found && found.network === networkOf(request) ? found : null;
	};

	const page = (url: string, answer: (request: FastifyRequest) => Page) =>
		app.get(url, async (request, reply) => {
			if (!isPageView(request.method, request.headers))
				return reply.code(403).send("Forbidden");
			return sendPage(
				reply,
				guestNetwork(networkOf(request)) ? answer(request) : AWAY,
				state.version,
			);
		});

	/** The picture of an app as the page carries it; nothing where neod holds none. */
	const pictureOf = (route: GatewayRoute): { picture?: string } => {
		const found = state.pictureOf?.(route);
		return found
			? {
					picture: `data:${found.mime};base64,${found.bytes.toString("base64")}`,
				}
			: {};
	};

	/** The guest's apps with the route of each. */
	const appsOf = (personId: string): Array<[string, PageApp]> => {
		const names = state.names();
		if (!names) return [];
		return accessOf(state.db, personId, state.routes()).flatMap((route) => {
			const client =
				route.auth === "login" ? clientOf(state.db, route.owner) : null;
			if (!client) return [];
			const app = {
				name: client.name,
				host: internalHost(route.label, names),
				...pictureOf(route),
			};
			return [[route.id, app] as [string, PageApp]];
		});
	};

	page("/", (request) => {
		const found = signedIn(request);
		const person = found && state.guests.get(found.personId);
		if (!found || !person) {
			const out = one(request.query, "out");
			return out === "here" || out === "everywhere"
				? gonePage(out === "everywhere", behindAccess(state.db))
				: signInPage();
		}
		const apps = new Map(appsOf(person.id));
		const now = state.clock();
		return ownPage({
			name: person.displayName,
			email: person.email,
			access: behindAccess(state.db),
			apps: [...apps.values()],
			signedIn: appSignIns(state.db, now, person.id, found.id).flatMap(
				({ grant, app }) => {
					const at = apps.get(app);
					return at ? [{ ...at, grant }] : [];
				},
			),
			passkeys: state.guestPasskeys.list(person.id).map((key) => ({
				id: key.id,
				name: key.name,
				used: lastUsed(key.lastUsedAt, now),
			})),
		});
	});
	// a page that only asks: signing out stays a button of this host's own script
	page("/signout", (request) =>
		signedIn(request) ? signOutOfAllPage(behindAccess(state.db)) : signInPage(),
	);
	page("/invite", () => invitePage(state.loginHost() ?? ""));

	app.get("/guest.js", async (request, reply) => {
		if (!guestNetwork(networkOf(request)))
			return reply.code(403).send("Forbidden");
		return reply.type("text/javascript; charset=utf-8").send(GUEST_SCRIPT);
	});

	/**
	 * A post of the host's own script. What fails here before the handler does not count against the address: a page of
	 * another origin could otherwise make this browser's address wait.
	 */
	const post = (
		url: string,
		handle: (request: FastifyRequest, reply: FastifyReply) => unknown,
	) =>
		app.post(url, { bodyLimit: GUEST_BODY_LIMIT }, async (request, reply) => {
			const { headers } = request;
			const site = header(headers, "sec-fetch-site");
			if (
				headers.origin !== `https://${state.loginHost()}` ||
				(site !== undefined && site !== "same-origin")
			)
				return reply.code(403).send({ error: "Refused." });
			if (!/^application\/json\s*(;|$)/i.test(headers["content-type"] ?? ""))
				return reply.code(415).send({ error: "Refused." });
			if (!guestNetwork(networkOf(request)))
				return reply.code(403).send({ error: AWAY.lines[0] });
			if (failures.blocked(ipOf(request), state.clock()))
				return reply.code(429).send({ error: "Too many tries." });
			try {
				return await handle(request, reply);
			} catch (error) {
				const status = error instanceof NeoError && STATUS[error.code];
				if (!status) throw error;
				return reply.code(status).send({ error: (error as Error).message });
			}
		});

	/** A wrong secret or passkey: counted, noted, answered. */
	const wrong = (request: FastifyRequest, reason: string) => {
		failures.fail(ipOf(request), state.clock());
		state.refuse(reason, ipOf(request));
	};
	const refused = (
		request: FastifyRequest,
		reply: FastifyReply,
		reason: string,
		message = "That did not work. Start again.",
	) => {
		wrong(request, reason);
		return reply.code(403).send({ error: message });
	};

	/** The invitation a secret opens, or why it opens none. */
	const invitationOf = (secret: string) => {
		const found = secret ? state.guests.invitation(secret) : null;
		// an unknown one reads as an old one
		return found ?? { closed: "expired" as const };
	};
	const CLOSED = "This link no longer works. Ask for a new one.";

	const start = (
		request: FastifyRequest,
		reply: FastifyReply,
		ceremony: Ceremony,
	) => {
		const made = ceremonies.create(ceremony.purpose, ceremony, ipOf(request));
		reply.header(
			"set-cookie",
			setCookie(
				pendingCookie(CEREMONY_COOKIE, made.id),
				made.secret,
				CEREMONY_MAX_AGE_S,
			),
		);
		return made.id;
	};
	/** The ceremony a request answers: only from the browser that asked, only for its purpose, and only once. */
	const take = (
		request: FastifyRequest,
		purpose: Ceremony["purpose"],
	): Ceremony | null => {
		const id = text(request.body, "ceremony");
		if (!TOKEN.test(id)) return null;
		const found = ceremonies.get(id);
		const secret = cookieOf(
			request.headers,
			pendingCookie(CEREMONY_COOKIE, id),
		);
		if (!found || !ceremonies.heldBy(id, secret)) return null;
		if (found.purpose !== purpose) return null;
		ceremonies.delete(id);
		return found;
	};

	/** A new sign-in for this browser; what it held before ends, with the apps it had opened. */
	const signIn = (
		request: FastifyRequest,
		reply: FastifyReply,
		personId: string,
		passkeyId: string,
	) => {
		const before = state.guestSessions.of(request.headers.cookie);
		if (before) state.guestSessions.end(before.id);
		const made = state.guestSessions.create({
			personId,
			passkeyId,
			network: networkOf(request),
			userAgent: header(request.headers, "user-agent") ?? "",
		});
		reply.header("set-cookie", [
			setCookie(GUEST_COOKIE, made.token, GUEST_SESSION_MS / 1000),
			// so that the next app asks here and does not go to the owner's panel by itself
			setCookie(WAY_COOKIE, "guest", WAY_MAX_AGE_S),
		]);
		writeAudit(state.db, state.clock(), {
			action: "guest.signed-in",
			target: personId,
			ip: ipOf(request),
		});
	};

	post("/guest/invite/open", (request, reply) => {
		const invite = invitationOf(text(request.body, "secret"));
		if ("closed" in invite) {
			wrong(request, "invitation");
			return reply.send({ closed: invite.closed });
		}
		const person = state.guests.get(invite.personId);
		return reply.send({
			name: person?.displayName ?? "",
			apps: appsOf(invite.personId).map(([, app]) => app),
		});
	});

	post("/guest/invite/options", async (request, reply) => {
		const invite = invitationOf(text(request.body, "secret"));
		if ("closed" in invite)
			return refused(request, reply, "invitation", CLOSED);
		const options = await state.guestPasskeys.registrationOptions(
			invite.personId,
		);
		const ceremony = start(request, reply, {
			purpose: "register",
			challenge: options.challenge,
			inviteId: invite.inviteId,
		});
		return reply.send({ ceremony, options });
	});

	post("/guest/invite/register", async (request, reply) => {
		const invite = invitationOf(text(request.body, "secret"));
		if ("closed" in invite)
			return refused(request, reply, "invitation", CLOSED);
		const ceremony = take(request, "register");
		if (ceremony?.inviteId !== invite.inviteId)
			return refused(request, reply, "ceremony");
		let made: { personId: string; passkeyId: string };
		try {
			made = await state.guestPasskeys.register(
				invite.inviteId,
				text(request.body, "name"),
				ceremony.challenge,
				field(request.body, "response") as RegistrationResponseJSON,
			);
		} catch (error) {
			if (error instanceof NeoError && error.code === "FORBIDDEN")
				wrong(request, "passkey");
			throw error;
		}
		writeAudit(state.db, state.clock(), {
			action: "guest.link.used",
			target: made.personId,
			ip: ipOf(request),
		});
		signIn(request, reply, made.personId, made.passkeyId);
		return reply.send({ ok: true });
	});

	post("/guest/signin/options", async (request, reply) => {
		const options = await state.guestPasskeys.signInOptions();
		const ceremony = start(request, reply, {
			purpose: "signin",
			challenge: options.challenge,
		});
		return reply.send({ ceremony, options });
	});

	post("/guest/signin", async (request, reply) => {
		const ceremony = take(request, "signin");
		if (!ceremony) return refused(request, reply, "ceremony");
		const response = field(request.body, "response") as
			| AuthenticationResponseJSON
			| undefined;
		const found = response?.response
			? await state.guestPasskeys.signIn(
					ceremony.challenge,
					response,
					networkOf(request),
				)
			: null;
		if (!found) return refused(request, reply, "passkey");
		if (found.state === "off") return reply.send({ state: "off" });
		if (found.state !== "active") return refused(request, reply, "not-active");
		signIn(request, reply, found.personId, found.passkeyId);
		const under = text(request.body, "app");
		return reply.send({
			next:
				TOKEN.test(under) && state.appSignIns.get(under)
					? `/start?app=${under}`
					: "/",
		});
	});

	post("/guest/signout", (request, reply) => {
		const found = state.guestSessions.of(request.headers.cookie);
		if (found) {
			if (field(request.body, "everywhere") === true)
				state.guests.signOutEverywhere(found.personId, { ip: ipOf(request) });
			else state.guestSessions.end(found.id);
		}
		reply.header("set-cookie", clearCookie(GUEST_COOKIE));
		return reply.send({ ok: true });
	});

	post("/guest/app-signout", (request, reply) => {
		const found = signedIn(request);
		if (!found) return reply.code(403).send({ error: "Sign in first." });
		const grant = text(request.body, "grant");
		// only what this browser signed in to
		const here = appSignIns(state.db, state.clock(), found.personId, found.id);
		if (!here.some((signIn) => signIn.grant === grant))
			throw new NeoError("NOT_FOUND", "There is no such sign-in.");
		state.guests.signOutApp(found.personId, grant, { ip: ipOf(request) });
		return reply.send({ ok: true });
	});

	post("/guest/passkey/remove", (request, reply) => {
		const found = signedIn(request);
		if (!found) return reply.code(403).send({ error: "Sign in first." });
		state.guestPasskeys.remove(
			found.personId,
			text(request.body, "id"),
			{ ip: ipOf(request) },
			{ keepOne: true },
		);
		return reply.send({ ok: true });
	});
}
