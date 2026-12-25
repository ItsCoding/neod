import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import {
	networkOf,
	PasskeyVerifyAsk,
	SIGNIN_ID,
	type SignInConfig,
	type SignInEvent,
	stillRuns,
} from "@neo/shared";
import fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import Provider, { errors, type JWK } from "oidc-provider";
import { limitKeyOf } from "../drop/internal-protocol.js";
import { createAdapter, SignInsFull } from "./adapter.js";
import { NeodUnavailable, type SignInApi } from "./api-client.js";
import {
	Counter,
	SECRET_LOOK_EVERY_MS,
	WRONG_SECRETS_PER_APP,
	WRONG_SECRETS_WINDOW_MS,
} from "./limits.js";
import {
	homePage,
	noticePage,
	PAGE_CSP,
	START_AGAIN,
	signInPage,
} from "./pages.js";
import { createSignInProvider } from "./provider.js";
import { SIGNIN_SCRIPT } from "./script.js";

// neo-signin-public: the one part of the sign-in for apps that anyone can reach. It holds no database and nothing of neod.
// The routes below are all there are; the provider library sees a request only through one of them, and only after its Host
// was checked and written anew.
//
// Nothing of a request is ever printed: no path, no header, no body.

const AUTHORIZE_PER_SENDER = 30;
const AUTHORIZE_WINDOW_MS = 10 * 60_000;
const PASSKEY_FAILURES = 10;
const PASSKEY_WINDOW_MS = 15 * 60_000;
const REQUESTS_PER_SENDER = 300;
const REQUESTS_WINDOW_MS = 60_000;
// Calls to the token address that name an app this part has not heard of. Calls that name a known one are never counted:
// its server may share its address with anybody.
const UNKNOWN_PER_SENDER = 20;
const UNKNOWN_IN_ALL = 200;
const UNKNOWN_WINDOW_MS = 10 * 60_000;
const UNKNOWN_AT_ONCE = 4;
/** Sign-ins a browser can have open side by side. */
const FLOWS_AT_ONCE = 5;
const BODY_LIMIT = 16 * 1024;
const MAX_URL = 8 * 1024;
const MAX_HEADERS = 32 * 1024;
const EVENT_EVERY_MS = 60_000;

/** One cookie for each sign-in in progress, with its id in the name and the time it started as its value. */
const FLOW_PREFIX = "__Host-neo_flow_";
const SESSION_COOKIE = "__Host-neo_signin";

const HEADERS = {
	"strict-transport-security": "max-age=86400",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
};

/** A sign-in page of the caller's own, in the place of the passkey's. Only a test harness brings one. */
export interface LoginPage {
	show(uid: string): { html: string; csp: string };
	verify(
		uid: string,
		clientId: string,
		body: unknown,
	): Promise<{ sub: string } | { reason: string }>;
}

export interface SignInServerDeps {
	api: SignInApi;
	login?: LoginPage;
	/** Default true; false only in test harnesses. */
	requirePkce?: boolean;
	/** Whose `X-Forwarded-For` is believed: the gateway's, on the passed socket or (tests) on loopback. */
	trustForwardedFrom: "unix" | "loopback";
}

export type SignInServer = FastifyInstance & {
	/** Asks neod for the configuration. False while there is none, and every answer is then 503. */
	refresh(): Promise<boolean>;
};

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function addressOf(
	trust: SignInServerDeps["trustForwardedFrom"],
	raw: IncomingMessage,
): string | undefined {
	const peer = raw.socket.remoteAddress ?? "";
	const gateway = trust === "unix" ? peer === "" : LOOPBACK.has(peer);
	const said = raw.headers["x-forwarded-for"];
	const ip =
		gateway && typeof said === "string" && isIP(said.trim())
			? said.trim()
			: peer;
	return isIP(ip) ? ip : undefined;
}

/** Whom the limits count against. */
const senderOf = (
	trust: SignInServerDeps["trustForwardedFrom"],
	request: FastifyRequest,
): string => limitKeyOf(addressOf(trust, request.raw) ?? "0.0.0.0");

function cookiesOf(header: string | undefined): Array<[string, string]> {
	const found: Array<[string, string]> = [];
	for (const part of header?.split(";") ?? []) {
		const at = part.indexOf("=");
		if (at > 0)
			found.push([part.slice(0, at).trim(), part.slice(at + 1).trim()]);
	}
	return found;
}

const setCookie = (name: string, value: string, maxAge: number) =>
	`${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

/** The secret a call to the token address presents, however it presents it. */
function secretOf(request: FastifyRequest): string | undefined {
	const { authorization } = request.raw.headers;
	if (authorization === undefined)
		return typeof request.body === "string"
			? (new URLSearchParams(request.body).get("client_secret") ?? undefined)
			: undefined;
	const [scheme, token] = authorization.split(" ");
	if (scheme?.toLowerCase() !== "basic" || !token) return undefined;
	const text = Buffer.from(token, "base64").toString("utf8");
	const colon = text.indexOf(":");
	if (colon < 0) return undefined;
	try {
		return decodeURIComponent(text.slice(colon + 1).replaceAll("+", " "));
	} catch {
		return undefined;
	}
}

/** The app a call to `/token` is made for, if it says so in a way the provider would read. */
function clientIdOf(request: FastifyRequest): string | undefined {
	const { authorization } = request.raw.headers;
	if (authorization === undefined)
		return typeof request.body === "string"
			? (new URLSearchParams(request.body).get("client_id") ?? undefined)
			: undefined;
	const [scheme, token] = authorization.split(" ");
	if (scheme?.toLowerCase() !== "basic" || !token) return undefined;
	const [id = ""] = Buffer.from(token, "base64").toString("utf8").split(":");
	try {
		return decodeURIComponent(id.replaceAll("+", " "));
	} catch {
		return undefined;
	}
}

export async function createSignInServer(
	deps: SignInServerDeps,
): Promise<SignInServer> {
	const sent = new Map<SignInEvent["reason"], number>();
	/** Tells neod, at most once a minute for each reason. */
	const event = (reason: SignInEvent["reason"], client?: string) => {
		const now = Date.now();
		const until = (sent.get(reason) ?? 0) + EVENT_EVERY_MS;
		if (stillRuns(until, now, EVENT_EVERY_MS)) return;
		sent.set(reason, now);
		void deps.api.event(reason, client);
	};

	/** An error's kind and code, never its words: they may hold what a visitor sent. */
	const report = (error: unknown) => {
		const name = error instanceof Error ? error.name : "Error";
		const code = (error as { code?: unknown } | null)?.code;
		const safe =
			typeof code === "string" && /^[A-Z0-9_]{1,64}$/i.test(code)
				? ` ${code}`
				: "";
		process.stderr.write(`neo-signin-public: server error ${name}${safe}\n`);
		event("server-error");
	};

	/** The apps this part has heard of: from the configuration, and looked up since. */
	let known = new Set<string>();
	/** neod's answer for an app, remembered. */
	const lookUp = async (id: string) => {
		const client = await deps.api.client(id);
		if (client) {
			known.add(id);
			const { client_secret, client_secret_next } = client;
			secrets.set(
				id,
				client_secret_next
					? [client_secret, client_secret_next]
					: [client_secret],
			);
		} else {
			known.delete(id);
			secrets.delete(id);
		}
		return client;
	};
	/** Each known app's secret as neod last said it: two while neod does not know which one Cloudflare has. */
	const secrets = new Map<string, string[]>();
	/** The network of the request the library is answering. */
	const network = new AsyncLocalStorage<string>();
	const adapter = createAdapter(
		{ client: lookUp, records: deps.api.records },
		{ network: () => network.getStore() ?? "" },
	);
	// kept over a new configuration, so that a sign-in in progress goes on
	const cookieKeys = [randomBytes(32).toString("base64url")];
	type Current = {
		config: SignInConfig;
		provider: Provider;
		handle: (req: IncomingMessage, res: ServerResponse) => unknown;
	};
	let current: Current | null = null;

	function build(config: SignInConfig): Current {
		const provider = createSignInProvider({
			issuer: `https://${config.hostname}`,
			adapter,
			keys: config.keys as unknown as JWK[],
			cookieKeys,
			account: (sub, clientId) => deps.api.account(sub, clientId),
			requirePkce: deps.requirePkce,
		});
		// Koa would print the whole of an error it was not asked about
		provider.silent = true;
		(provider as unknown as NodeJS.EventEmitter).on("error", report);
		provider.on("server_error", (ctx, error) => {
			if (error instanceof SignInsFull) {
				ctx.status = 429;
				return event("limit-authorize");
			}
			if (error instanceof NeodUnavailable) ctx.status = 503;
			report(error);
		});
		provider.on("authorization.success", (ctx) => {
			const sub = ctx.oidc.session?.accountId;
			const client = ctx.oidc.client?.clientId;
			const ip = addressOf(deps.trustForwardedFrom, ctx.req);
			if (sub && client)
				void deps.api.signedIn({ sub, client, ...(ip ? { ip } : {}) });
		});
		provider.on("grant.error", (ctx, error) => {
			if ((error as { error?: string }).error === "invalid_client")
				event("client-secret", ctx.oidc?.client?.clientId);
		});
		// The library's own interaction cookies cannot be `__Host-` ones, which no other name under the same domain can set.
		// These are, and the pages of a sign-in answer only the browser that holds its one.
		provider.use(async (ctx, next) => {
			await next();
			// the library lists more than /authorize takes here, and has no setting for it
			if (ctx.path === "/.well-known/openid-configuration" && ctx.body)
				(ctx.body as Record<string, unknown>).response_modes_supported = [
					"query",
				];
			if (ctx.status !== 303) return;
			const to = ctx.response.get("location");
			if (to.startsWith("/interaction/")) {
				const name = FLOW_PREFIX + to.slice("/interaction/".length);
				const older = cookiesOf(ctx.req.headers.cookie)
					.filter(([n]) => n.startsWith(FLOW_PREFIX) && n !== name)
					.sort((a, b) => Number(b[1]) - Number(a[1]));
				for (const [old] of older.slice(FLOWS_AT_ONCE - 1))
					ctx.append("set-cookie", setCookie(old, "", 0));
				ctx.append("set-cookie", setCookie(name, String(Date.now()), 600));
			} else if (ctx.path.startsWith("/authorize/")) {
				// this sign-in is finished
				const uid = ctx.path.slice("/authorize/".length);
				ctx.append("set-cookie", setCookie(FLOW_PREFIX + uid, "", 0));
			}
		});
		return { config, provider, handle: provider.callback() };
	}

	async function refresh(): Promise<boolean> {
		try {
			const config = await deps.api.config();
			if (!config) current = null;
			else if (current?.config.version !== config.version)
				current = build(config);
			if (config) known = new Set(config.clients);
		} catch (error) {
			current = null;
			if (!(error instanceof NeodUnavailable)) report(error);
		}
		return current !== null;
	}

	const use = (): Current => {
		if (!current) throw new NeodUnavailable();
		return current;
	};

	const plain = (reply: FastifyReply, status: number, text: string) =>
		reply
			.code(status)
			.headers({ ...HEADERS, "cache-control": "no-store" })
			.type("text/plain; charset=utf-8")
			.send(text);

	const html = (
		reply: FastifyReply,
		body: string,
		status = 200,
		csp = PAGE_CSP,
	) =>
		reply
			.code(status)
			.headers({
				...HEADERS,
				"cache-control": "no-store",
				"content-security-policy": csp,
			})
			.type("text/html; charset=utf-8")
			.send(body);

	const json = (reply: FastifyReply, value: unknown, status = 200) =>
		reply
			.code(status)
			.headers({ ...HEADERS, "cache-control": "no-store" })
			.send(value);

	const app = fastify({
		logger: false,
		bodyLimit: BODY_LIMIT,
		exposeHeadRoutes: false,
		http: { maxHeaderSize: MAX_HEADERS },
		connectionTimeout: 60_000,
		requestTimeout: 60_000,
		keepAliveTimeout: 5_000,
		forceCloseConnections: true,
		frameworkErrors: (_error, _request, reply) =>
			plain(reply, 400, "Bad request"),
	});
	app.server.headersTimeout = 15_000;

	// bodies are taken as they are: each route reads its own
	app.removeAllContentTypeParsers();
	app.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) =>
		done(null, body),
	);

	app.setNotFoundHandler((_request, reply) => plain(reply, 404, "Not found"));
	app.setErrorHandler((error, _request, reply) => {
		if (error instanceof NeodUnavailable)
			return plain(reply, 503, "Unavailable");
		if (error instanceof errors.SessionNotFound)
			return html(reply, noticePage(START_AGAIN), 403);
		const status = (error as { statusCode?: number }).statusCode;
		if (status && status >= 400 && status < 500)
			return plain(reply, status, "Refused");
		report(error);
		return plain(reply, 500, "Server error");
	});

	const everyone = new Counter(REQUESTS_PER_SENDER, REQUESTS_WINDOW_MS);
	const starts = new Counter(AUTHORIZE_PER_SENDER, AUTHORIZE_WINDOW_MS);
	const failures = new Counter(PASSKEY_FAILURES, PASSKEY_WINDOW_MS);

	app.addHook("onRequest", async (request, reply) => {
		if (!current) return plain(reply, 503, "Unavailable");
		const name = current.config.hostname.toLowerCase();
		const { headers, url = "" } = request.raw;
		const forwarded = headers["x-forwarded-host"];
		if (
			headers.host?.toLowerCase() !== name ||
			(forwarded !== undefined && String(forwarded).toLowerCase() !== name)
		)
			return plain(reply, 421, "Misdirected request");
		headers.host = name;
		headers["x-forwarded-host"] = name;
		headers["x-forwarded-proto"] = "https";
		if (url.length > MAX_URL) return plain(reply, 414, "Too long");
		// An app redeems its codes from one address, which others may share: nothing they did there may stop it.
		if (request.method === "POST" && request.routeOptions.url === "/token")
			return;
		const sender = senderOf(deps.trustForwardedFrom, request);
		if (everyone.spent(sender)) {
			event("limit-requests");
			return plain(reply, 429, "Too many requests");
		}
		everyone.count(sender);
	});

	/** Hands the request to the provider library, which answers it. */
	const provide = (request: FastifyRequest, reply: FastifyReply) => {
		const { handle } = use();
		reply.hijack();
		for (const [name, value] of Object.entries(HEADERS))
			reply.raw.setHeader(name, value);
		// the library takes a body that was already read from here
		if (typeof request.body === "string")
			(request.raw as IncomingMessage & { body?: string }).body = request.body;
		const from = networkOf(addressOf(deps.trustForwardedFrom, request.raw));
		network.run(from, () => handle(request.raw, reply.raw));
	};

	app.get("/.well-known/openid-configuration", provide);
	app.get("/jwks", provide);
	const strangers = new Counter(UNKNOWN_PER_SENDER, UNKNOWN_WINDOW_MS);
	const allStrangers = new Counter(UNKNOWN_IN_ALL, UNKNOWN_WINDOW_MS, 1);
	let looking = 0;
	const refuseToken = (reply: FastifyReply, status: 401 | 429) => {
		event("client-secret");
		if (status === 401) reply.header("www-authenticate", "Basic");
		return json(
			reply,
			status === 401
				? {
						error: "invalid_client",
						error_description: "client authentication failed",
					}
				: { error: "temporarily_unavailable" },
			status,
		);
	};
	// Wrong secrets for a known app are taken to neod only so often; the right one is never held by them.
	const wrongSecrets = new Counter(
		WRONG_SECRETS_PER_APP,
		WRONG_SECRETS_WINDOW_MS,
	);
	const lookedAt = new Map<string, number>();
	async function rightSecret(id: string, request: FastifyRequest) {
		const presented = secretOf(request);
		if (presented === undefined) return false;
		const digest = (text: string) => createHash("sha256").update(text).digest();
		const same = () =>
			(secrets.get(id) ?? []).some((secret) =>
				timingSafeEqual(digest(secret), digest(presented)),
			);
		if (same()) return true;
		const until = (lookedAt.get(id) ?? 0) + SECRET_LOOK_EVERY_MS;
		if (stillRuns(until, Date.now(), SECRET_LOOK_EVERY_MS)) return false;
		lookedAt.set(id, Date.now());
		await lookUp(id);
		return same();
	}
	app.post("/token", async (request, reply) => {
		const id = clientIdOf(request);
		if (id !== undefined && known.has(id)) {
			if (wrongSecrets.spent(id) && !(await rightSecret(id, request)))
				return refuseToken(reply, 429);
			reply.raw.once("finish", () => {
				if (reply.raw.statusCode === 401) wrongSecrets.count(id);
			});
			return provide(request, reply);
		}
		// An app this part has not heard of. Counted before neod is asked, and given back if it turns out to be one.
		const sender = senderOf(deps.trustForwardedFrom, request);
		if (
			strangers.spent(sender) ||
			allStrangers.spent("") ||
			looking >= UNKNOWN_AT_ONCE
		)
			return refuseToken(reply, 429);
		strangers.count(sender);
		allStrangers.count("");
		let nobody = false;
		looking += 1;
		try {
			nobody = !(id !== undefined && SIGNIN_ID.test(id) && (await lookUp(id)));
		} finally {
			looking -= 1;
			if (!nobody) {
				strangers.giveBack(sender);
				allStrangers.giveBack("");
			}
		}
		return nobody ? refuseToken(reply, 401) : provide(request, reply);
	});
	app.get("/userinfo", provide);
	app.post("/userinfo", provide);

	app.get("/authorize", (request, reply) => {
		const sender = senderOf(deps.trustForwardedFrom, request);
		if (starts.spent(sender)) {
			event("limit-authorize");
			return plain(reply, 429, "Too many requests");
		}
		starts.count(sender);
		const query = new URL(request.url, "http://x").searchParams;
		if (query.getAll("response_mode").some((mode) => mode !== "query"))
			return plain(reply, 400, "Sign-in refused: unsupported_response_mode");
		return provide(request, reply);
	});

	const ofThisBrowser = (request: FastifyRequest) => {
		const { uid } = request.params as { uid: string };
		return cookiesOf(request.raw.headers.cookie).some(
			([name]) => name === FLOW_PREFIX + uid,
		);
	};

	app.get("/authorize/:uid", (request, reply) => {
		if (!ofThisBrowser(request))
			return html(reply, noticePage(START_AGAIN), 403);
		return provide(request, reply);
	});

	/** The interaction of this browser that the address names. */
	async function interactionOf(request: FastifyRequest, reply: FastifyReply) {
		if (!ofThisBrowser(request))
			throw new errors.SessionNotFound("not this browser's sign-in");
		const { provider } = use();
		const details = await provider.interactionDetails(request.raw, reply.raw);
		if (details.uid !== (request.params as { uid: string }).uid)
			throw new errors.SessionNotFound("another sign-in");
		return { provider, details };
	}

	app.get("/interaction/:uid", async (request, reply) => {
		const { provider, details } = await interactionOf(request, reply);
		// No consent screen: who may use an app was decided by the owner of neod.
		if (details.prompt.name === "consent") {
			const to = await provider.interactionResult(
				request.raw,
				reply.raw,
				{ consent: {} },
				{ mergeWithLastSubmission: true },
			);
			return reply.headers(HEADERS).redirect(to, 303);
		}
		if (details.prompt.name !== "login")
			return html(reply, noticePage(START_AGAIN), 403);
		if (!deps.login) {
			// an app that is gone by now gets no sign-in
			const client = await lookUp(String(details.params.client_id));
			if (!client) return html(reply, noticePage(START_AGAIN), 403);
			return html(reply, signInPage(client.client_name));
		}
		const shown = deps.login.show(details.uid);
		return html(reply, shown.html, 200, shown.csp);
	});

	/** Only a page of this service's own may post: another origin's cannot, whatever cookies the browser sends with it. */
	const ownPage = async (request: FastifyRequest, reply: FastifyReply) => {
		const { headers } = request.raw;
		const site = headers["sec-fetch-site"];
		if (
			headers.origin !== `https://${use().config.hostname.toLowerCase()}` ||
			(site !== undefined && site !== "same-origin")
		)
			return plain(reply, 403, "Refused");
		if (!/^application\/json\s*(;|$)/i.test(headers["content-type"] ?? ""))
			return plain(reply, 415, "Refused");
	};

	/** The interaction that waits for a passkey. */
	async function waiting(request: FastifyRequest, reply: FastifyReply) {
		const found = await interactionOf(request, reply);
		if (found.details.prompt.name !== "login")
			throw new errors.SessionNotFound("nothing to sign in to");
		return { ...found, sender: senderOf(deps.trustForwardedFrom, request) };
	}

	/** Answers 429 when `sender` has no try left. */
	const spent = (sender: string, reply: FastifyReply) => {
		if (!failures.spent(sender)) return false;
		event("limit-passkey");
		plain(reply, 429, "Too many requests");
		return true;
	};

	app.post(
		"/interaction/:uid/options",
		{ onRequest: ownPage },
		async (request, reply) => {
			const { details, sender } = await waiting(request, reply);
			if (spent(sender, reply)) return reply;
			if (deps.login) return plain(reply, 404, "Not found");
			const ip = addressOf(deps.trustForwardedFrom, request.raw);
			return json(reply, await deps.api.passkeyOptions(details.uid, ip));
		},
	);

	app.post(
		"/interaction/:uid/verify",
		{ onRequest: ownPage },
		async (request, reply) => {
			const { provider, details, sender } = await waiting(request, reply);
			let body: unknown;
			try {
				body = JSON.parse(String(request.body));
			} catch {
				return plain(reply, 400, "Refused");
			}
			const client = String(details.params.client_id);
			const asked = PasskeyVerifyAsk.safeParse({
				interaction: details.uid,
				client,
				response: (body as { response?: unknown } | null)?.response,
				ip: addressOf(deps.trustForwardedFrom, request.raw),
			});
			if (!deps.login && !asked.success) return plain(reply, 400, "Refused");
			if (spent(sender, reply)) return reply;
			// counted before the answer is there, so that tries sent at once count too, and given back if it was not wrong
			failures.count(sender);
			let wrong = false;
			let outcome: { sub: string } | { reason: string };
			try {
				outcome = deps.login
					? await deps.login.verify(details.uid, client, body)
					: await deps.api.passkeyVerify(asked.data as PasskeyVerifyAsk);
				wrong = "reason" in outcome && outcome.reason === "passkey";
			} finally {
				if (!wrong) failures.giveBack(sender);
			}
			if ("reason" in outcome)
				return json(reply, { reason: outcome.reason }, 403);
			// Somebody else signed in here before, in this tab or another. Left in place, the library would answer with a page
			// of a logout that is off.
			const here = await sessionOf(request, reply);
			if (here.accountId && here.accountId !== outcome.sub)
				await here.destroy();
			if (details.session && details.session.accountId !== outcome.sub) {
				delete details.session;
				await details.save(details.exp - Math.floor(Date.now() / 1000));
			}
			const redirectTo = await provider.interactionResult(
				request.raw,
				reply.raw,
				{
					login: {
						accountId: outcome.sub,
						amr: ["hwk"],
						// the time of the passkey: nothing done later moves it
						ts: Math.floor(Date.now() / 1000),
						remember: false,
					},
				},
				{ mergeWithLastSubmission: false },
			);
			return json(reply, { redirectTo });
		},
	);

	app.get("/signin.js", (_request, reply) =>
		reply
			.headers({ ...HEADERS, "cache-control": "no-store" })
			.type("text/javascript; charset=utf-8")
			.send(SIGNIN_SCRIPT),
	);

	const sessionOf = (request: FastifyRequest, reply: FastifyReply) => {
		const { provider } = use();
		return provider.Session.get(provider.createContext(request.raw, reply.raw));
	};

	app.get("/", async (request, reply) =>
		html(reply, homePage(!!(await sessionOf(request, reply)).accountId)),
	);

	app.post("/signout", { onRequest: ownPage }, async (request, reply) => {
		const session = await sessionOf(request, reply);
		if (session.accountId) await session.destroy();
		reply.header(
			"set-cookie",
			[SESSION_COOKIE, `${SESSION_COOKIE}.sig`].map(
				(name) => `${name}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`,
			),
		);
		return json(reply, {});
	});

	await refresh();
	return Object.assign(app, { refresh }) as unknown as SignInServer;
}
