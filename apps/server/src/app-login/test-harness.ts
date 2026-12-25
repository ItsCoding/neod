import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type {
	GatewayRoute,
	LoginPolicy,
	Network,
	RouteAuth,
	RouteOwner,
} from "@neo/shared";
import type {
	AuthenticationResponseJSON,
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
	RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { eq } from "drizzle-orm";
import fastify, { type FastifyInstance } from "fastify";
import { createAuth } from "../auth/sessions.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	appPasskey,
	appPerson,
	loginDevice,
	owner,
	session,
	stack,
} from "../db/schema.js";
import { ServiceGrants } from "../desktop/grants.js";
import { createServiceAuthApp } from "../desktop/listener.js";
import {
	buildCaddyConfig,
	CHECK_PATH,
	SVC_COOKIE,
} from "../gateway/caddy-config.js";
import { LEADS_TO_HEADER } from "../gateway/leads-to.js";
import { otherNeodsOf } from "../gateway/other-neod.js";
import { SecretStore } from "../secrets/store.js";
import { renewClient, saveClient, storedClient } from "./clients.js";
import { giveAccess, takeAccess } from "./guest-access.js";
import { createGuestSessions, GUEST_COOKIE } from "./guest-sessions.js";
import { createGuests } from "./guests.js";
import { createPassKeys } from "./keys.js";
import { createAppLogin } from "./wiring.js";

// A small world for the sign-in to apps: the three doors Caddy leads to (the check and the app host's own paths, the
// sign-in host, the panel), a database, and browsers with cookie jars that follow redirects. The part of Caddy is played
// by `Browser.request`: the check before every request of an app, identity headers copied from a 2xx answer only. What
// the check is told about the route comes from the configuration neod would write (`holdCaddy` keeps an older one).

export const PANEL = "neo.lab.example.net";
export const LOGIN = "login.lab.example.net";
export const APP = "immich.lab.example.net";
export const APP2 = "grafana.lab.example.net";
export const HOME_IP = "192.168.1.50";
export const TAILNET_IP = "100.64.0.9";

const NAMES = { base: "example.net", sub: "lab" };
const IDENTITY = [
	"remote-user",
	"remote-email",
	"remote-name",
	"remote-groups",
];

const POLICY: LoginPolicy = {
	require: "session",
	tellApp: true,
	skipLan: false,
	openPaths: [],
};

const route = (id: string, label: string, auth: RouteAuth): GatewayRoute => ({
	id,
	label,
	listener: "internal",
	owner: { kind: "stack", id: label },
	upstream: {
		host: "192.168.1.50",
		port: 3000,
		scheme: "http",
		tlsInsecure: false,
	},
	access: { kind: "any" },
	auth,
	createdAt: 1,
	updatedAt: 1,
});

export interface Answer {
	url: string;
	status: number;
	headers: Record<string, string | string[] | number | undefined>;
	body: string;
	/** For a request that reached the app: the identity headers it was given. */
	app?: Record<string, string>;
	/** And the signed pass, when it was given one. */
	pass?: string;
}

const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");

/** A panel session on a known device, as `test/signin.ts` makes it (a test helper the build cannot import). */
function panelSession(db: Db, network: Network, now: number) {
	const token = randomBytes(32).toString("hex");
	const id = randomUUID();
	const deviceId = randomUUID();
	db.insert(loginDevice)
		.values({
			id: deviceId,
			tokenHash: sha256(randomUUID()),
			name: "Test browser",
			createdAt: now,
			approvedAt: now,
			approvedVia: "cli",
		})
		.run();
	db.insert(session)
		.values({
			id,
			tokenHash: sha256(token),
			ownerId: "owner",
			createdAt: now,
			lastSeenAt: now,
			expiresAt: now + 30 * 24 * 3_600_000,
			network,
			deviceId,
		})
		.run();
	return { id, token };
}

/** A stack with no direct port, as the owner of a route: neod sees what such an app publishes. */
export function addStack(db: Db, id: string): void {
	db.insert(stack)
		.values({
			id,
			name: id,
			sourceKind: "inline",
			source: { kind: "inline" },
			tags: [],
			autoDeploy: { mode: "manual", pollMinutes: 5 },
			restartPolicy: "unless-stopped",
			hooks: { pre: "", post: "" },
			limits: {},
			createdAt: 1,
			updatedAt: 1,
		} as unknown as typeof stack.$inferInsert)
		.run();
}

/** `vaultKey: false`: a server without `secret.key`. */
export async function createWorld(
	cleanup: Array<() => unknown>,
	options: {
		vaultKey?: boolean;
		/** The picture neod holds of an app, by its route's id. */
		pictures?: Record<string, { bytes: Buffer; mime: string }>;
	} = {},
) {
	const db: Db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	addStack(db, "immich");
	addStack(db, "grafana");
	const clock = { now: 1_800_000_000_000 };
	db.insert(owner)
		.values({ id: "owner", passwordHash: "x", createdAt: clock.now })
		.run();
	db.update(appPerson)
		.set({ shortName: "sam", email: "sam@example.com", updatedAt: 1 })
		.where(eq(appPerson.kind, "owner"))
		.run();
	const auth = createAuth(db, {
		now: () => clock.now,
		dataKey: randomBytes(32),
	});

	let routes = [
		route("loginroute00", "immich", "login"),
		route("loginroute01", "grafana", "login"),
	];
	const ownerOf = (label: string): RouteOwner => ({ kind: "stack", id: label });
	const clients = {
		immich: saveClient(db, clock.now, ownerOf("immich"), {
			name: "Immich",
			policy: POLICY,
			enabled: true,
		}),
		grafana: saveClient(db, clock.now, ownerOf("grafana"), {
			name: "Grafana",
			policy: POLICY,
			enabled: true,
		}),
	};

	const secrets = new SecretStore(
		db,
		options.vaultKey === false ? undefined : randomBytes(32),
		() => clock.now,
	);
	const passKeys = createPassKeys(db, secrets, () => clock.now);

	const network = (
		_headers: IncomingHttpHeaders,
		ip: string | undefined,
	): Network =>
		ip?.startsWith("192.168.")
			? "lan"
			: ip?.startsWith("100.")
				? "tailscale"
				: "internet";

	/** What each host's route says of itself in the configuration neod would write for the routes as they are now. */
	const written = (): Map<string, string> => {
		const config = buildCaddyConfig({
			names: NAMES,
			listen: { lan: "192.168.1.20", tailscale: null },
			panelPort: 8080,
			routes,
			issuer: "internal",
			acmeCa: "staging",
			tokenFile: "/var/lib/neo-gateway/caddy/cf-dns-token",
			svcAuthSocket: "/run/neo/svc-auth.sock",
			appLogin: { socket: "/run/neo/app-login.sock" },
			adminSocket: "unix//run/neo-caddy/admin.sock|0660",
			storageRoot: "/var/lib/neo-caddy/data",
			audienceOf: (r) => storedClient(db, r.owner)?.id ?? null,
			otherNeods: otherNeodsOf(db, routes),
		}) as {
			apps: {
				http: {
					servers: {
						internal: { routes: { match?: { host?: string[] }[] }[] };
					};
				};
			};
		};
		const says = new Map<string, string>();
		for (const entry of config.apps.http.servers.internal.routes) {
			const host = entry.match?.[0]?.host?.[0];
			const found = new RegExp(`"${LEADS_TO_HEADER}":\\["([^"]+)"\\]`).exec(
				JSON.stringify(entry),
			);
			if (host && found?.[1] && !says.has(host)) says.set(host, found[1]);
		}
		return says;
	};
	/** Null: Caddy holds what neod would write now. */
	let held: Map<string, string> | null = null;
	const saysAt = (host: string) => (held ?? written()).get(host);

	const guests = createGuests(db, () => clock.now);
	const guestSessions = createGuestSessions(db, () => clock.now);
	/** Every session id the grants asked the owner's session table about. */
	const ownerAskedAbout: string[] = [];
	const routeOf = (label: string): GatewayRoute => {
		const found = routes.find((r) => r.label === label);
		if (!found) throw new Error(`no address ${label}`);
		return found;
	};

	/** As at a start of neod: everything that is kept in memory is new. */
	const start = async () => {
		const grants = new ServiceGrants({
			clock: () => clock.now,
			routes: () => routes,
			names: () => NAMES,
			isLive: (id) => {
				ownerAskedAbout.push(id);
				return auth.isActive(id);
			},
			isGuestLive: (id) => guestSessions.live(id),
			db,
			loginEnabled: () => true,
		});
		const appLogin = createAppLogin({
			db,
			clock: () => clock.now,
			routes: () => routes,
			names: () => NAMES,
			grants,
			isLive: (id) => auth.isActive(id),
			session: (cookie, at) => auth.validate(cookie, at),
			network,
			passKeys,
			pictureOf: (route) => options.pictures?.[route.id] ?? null,
		});
		const listener = await createServiceAuthApp({
			grants,
			login: appLogin.gate,
			network: (headers, ip) => network(headers, ip),
			panelOrigins: () => [`https://${PANEL}`],
			audit: () => {},
		});
		const signIn = await appLogin.signIn();
		const panel: FastifyInstance = fastify({ logger: false });
		appLogin.panel(panel, (request) =>
			network(request.headers, String(request.headers["x-forwarded-for"])),
		);
		for (const app of [listener, signIn, panel])
			cleanup.push(() => app.close());
		return { grants, listener, signIn, panel };
	};

	let doors = await start();

	const world = {
		db,
		clock,
		auth,
		clients,
		passKeys,
		get doors() {
			return doors;
		},
		async restart() {
			doors = await start();
		},
		routes: () => routes,
		saysAt,
		/** Caddy takes no new configuration from here on: it goes on with what neod would write now. */
		holdCaddy() {
			held = written();
		},
		/** Caddy takes what neod writes again. */
		loadCaddy() {
			held = null;
		},
		/** The address leads elsewhere; `newId` as for a move (a machine that only got another address keeps its id). */
		move(
			label: string,
			upstream: { host?: string; port?: number },
			{ newId = true }: { newId?: boolean } = {},
		) {
			routes = routes.map((r) =>
				r.label === label
					? {
							...r,
							upstream: { ...r.upstream, ...upstream } as typeof r.upstream,
						}
					: r,
			);
			const owner = routes.find((r) => r.label === label)?.owner;
			if (newId && owner?.kind === "stack")
				renewClient(db, owner.kind, owner.id);
		},
		/** The address is removed. */
		drop(label: string) {
			routes = routes.filter((r) => r.label !== label);
		},
		/** The address gets another name; the app and its id stay. */
		rename(label: string, to: string) {
			routes = routes.map((r) => (r.label === label ? { ...r, label: to } : r));
		},
		guests,
		guestSessions,
		ownerAskedAbout,
		/**
		 * A guest who set up a passkey, has these apps and is signed in on the sign-in host from the browser's network. The
		 * passkey is a row without a key: a test of the ceremony makes its own.
		 */
		guest(
			name: string,
			apps: ReadonlyArray<"immich" | "grafana">,
			browser: Browser,
		) {
			const { id } = guests.add(
				{ name, email: `${name}@example.com`, shortName: name },
				{},
			);
			const passkeyId = randomUUID();
			db.insert(appPasskey)
				.values({
					id: passkeyId,
					personId: id,
					credentialId: randomUUID(),
					publicKey: Buffer.from([1]),
					counter: 0,
					rpId: NAMES.base,
					name: "Phone",
					createdAt: clock.now,
				})
				.run();
			db.update(appPerson)
				.set({ state: "active" })
				.where(eq(appPerson.id, id))
				.run();
			for (const label of apps)
				giveAccess(db, clock.now, id, routeOf(label), {});
			const made = guestSessions.create({
				personId: id,
				passkeyId,
				network: network({}, browser.ip),
				userAgent: "Test browser",
			});
			browser.set(LOGIN, GUEST_COOKIE, made.token);
			return {
				id,
				passkeyId,
				sessionId: made.id,
				sessionEndsAt: made.expiresAt,
			};
		},
		/** The grant a sign-in to the app gives, set as the browser's cookie on the app's host. */
		grantTo(
			browser: Browser,
			guest: { id: string; sessionId: string; sessionEndsAt: number },
			label: "immich" | "grafana",
		): string {
			const result = doors.grants.issueLogin({
				holder: "guest",
				personId: guest.id,
				sessionId: guest.sessionId,
				sessionEndsAt: guest.sessionEndsAt,
				routeId: routeOf(label).id,
				clientId: clients[label],
				network: network({}, browser.ip),
			});
			if (!result.ok) throw new Error(result.reason);
			browser.set(label === "immich" ? APP : APP2, SVC_COOKIE, result.grant);
			return result.grant;
		},
		/** A guest as the owner adds one, with these apps; `secret` is the one of the invitation's link. */
		invite(name: string, apps: ReadonlyArray<"immich" | "grafana"> = []) {
			const { id, secret } = guests.add(
				{ name, email: `${name}@example.com`, shortName: name },
				{},
			);
			for (const label of apps)
				giveAccess(db, clock.now, id, routeOf(label), {});
			return { id, secret };
		},
		give(guest: { id: string }, label: "immich" | "grafana") {
			giveAccess(db, clock.now, guest.id, routeOf(label), {});
		},
		take(guest: { id: string }, label: "immich" | "grafana") {
			takeAccess(db, clock.now, guest.id, routeOf(label), {});
		},
		/** A state written behind the back of the calls, as a command or a restore could. */
		setState(guest: { id: string }, state: "active" | "off" | "removed") {
			db.update(appPerson)
				.set({ state })
				.where(eq(appPerson.id, guest.id))
				.run();
		},
		setAuth(label: string, value: RouteAuth) {
			routes = routes.map((r) =>
				r.label === label ? { ...r, auth: value } : r,
			);
		},
		setPolicy(label: "immich" | "grafana", change: Partial<LoginPolicy>) {
			saveClient(db, clock.now, ownerOf(label), {
				name: label === "immich" ? "Immich" : "Grafana",
				policy: { ...POLICY, ...change },
				enabled: true,
			});
		},
		/** A direct port for the app's stack, as the owner adds one. */
		addPort(label: "immich" | "grafana") {
			db.update(stack)
				.set({ direct: { service: "web", containerPort: 80, hostPort: 8000 } })
				.where(eq(stack.id, label))
				.run();
		},
		/** The app's sign-in switched off or on, its rules as at the start. */
		setEnabled(label: "immich" | "grafana", enabled: boolean) {
			saveClient(db, clock.now, ownerOf(label), {
				name: label === "immich" ? "Immich" : "Grafana",
				policy: POLICY,
				enabled,
			});
		},
		/** A browser of the owner; `signedIn`: with a session of the panel on its network. */
		browser(options: { signedIn?: boolean; ip?: string } = {}) {
			const browser = new Browser(() => doors, options.ip ?? HOME_IP, saysAt);
			if (options.signedIn !== false) world.signIn(browser);
			return browser;
		},
		/** A sign-in of the owner at the panel, on the browser's network; answers the session's id. */
		signIn(browser: Browser): string {
			const made = panelSession(db, network({}, browser.ip), clock.now);
			browser.set(PANEL, "neo_session", made.token);
			return made.id;
		},
	};
	return world;
}

export class Browser {
	private readonly jar = new Map<string, Map<string, string>>();
	/** Cookie names (or their start) this browser does not keep. */
	readonly refuses = new Set<string>();
	/** Every `Set-Cookie` line of every answer. */
	readonly setCookies: Array<{ host: string; line: string }> = [];

	constructor(
		private readonly doors: () => {
			listener: FastifyInstance;
			signIn: FastifyInstance;
			panel: FastifyInstance;
		},
		public ip: string,
		/** What the route Caddy holds for a host says of itself (`leads-to.ts`). */
		private readonly saysAt: (host: string) => string | undefined = () =>
			undefined,
	) {}

	set(host: string, name: string, value: string): void {
		const cookies = this.jar.get(host) ?? new Map<string, string>();
		cookies.set(name, value);
		this.jar.set(host, cookies);
	}

	forget(host: string, name: string): void {
		this.jar.get(host)?.delete(name);
	}

	forgetAll(host: string): void {
		this.jar.delete(host);
	}

	cookies(host: string): Record<string, string> {
		return Object.fromEntries(this.jar.get(host) ?? []);
	}

	private cookieHeader(host: string): string | undefined {
		const cookies = [...(this.jar.get(host) ?? [])];
		return cookies.length === 0
			? undefined
			: cookies.map(([n, v]) => `${n}=${v}`).join("; ");
	}

	private keep(host: string, header: unknown): void {
		const lines = Array.isArray(header) ? header : header ? [header] : [];
		for (const line of lines.map(String)) {
			this.setCookies.push({ host, line });
			const [pair = ""] = line.split(";");
			const at = pair.indexOf("=");
			const name = pair.slice(0, at);
			if ([...this.refuses].some((start) => name.startsWith(start))) continue;
			if (/;\s*Max-Age=0(;|$)/i.test(line)) this.jar.get(host)?.delete(name);
			else this.set(host, name, pair.slice(at + 1));
		}
	}

	/** One request, no redirect followed. By default a top-level navigation. */
	async request(
		url: string,
		options: {
			method?: string;
			headers?: Record<string, string>;
			site?: string;
			/** For the sign-in host. */
			body?: string;
		} = {},
	): Promise<Answer> {
		const { host, pathname, search } = new URL(url);
		const method = (options.method ?? "GET") as "GET";
		const path = `${pathname}${search}`;
		const cookie = this.cookieHeader(host);
		const headers: Record<string, string> = {
			"sec-fetch-mode": "navigate",
			"sec-fetch-dest": "document",
			"sec-fetch-site": options.site ?? "none",
			accept: "text/html,application/xhtml+xml",
			...(cookie === undefined ? {} : { cookie }),
			...options.headers,
		};
		for (const [name, value] of Object.entries(headers))
			if (value === "") delete headers[name];
		const { listener, signIn, panel } = this.doors();
		const forwarded = { "x-forwarded-for": this.ip };
		const answer = (response: {
			statusCode: number;
			headers: Answer["headers"];
			body: string;
		}): Answer => {
			this.keep(host, response.headers["set-cookie"]);
			return {
				url,
				status: response.statusCode,
				headers: response.headers,
				body: response.body,
			};
		};
		if (host === LOGIN)
			return answer(
				await signIn.inject({
					method,
					url: path,
					...(options.body === undefined ? {} : { payload: options.body }),
					headers: {
						...headers,
						...forwarded,
						host,
						"x-neo-listener": "app-login",
					},
				}),
			);
		if (host === PANEL)
			return answer(
				await panel.inject({
					method,
					url: path,
					remoteAddress: "127.0.0.1",
					headers: {
						...headers,
						...forwarded,
						host,
						"x-forwarded-proto": "https",
					},
				}),
			);
		const listenerHeaders = {
			...headers,
			...forwarded,
			"x-neo-listener": "svc-auth",
			"x-forwarded-host": host,
		};
		if (pathname.startsWith("/.well-known/neo-"))
			return answer(
				await listener.inject({ method, url: path, headers: listenerHeaders }),
			);
		// Caddy writes this itself, over whatever a visitor sent
		const says = this.saysAt(host);
		const asked: Record<string, string> = { ...listenerHeaders };
		delete asked[LEADS_TO_HEADER.toLowerCase()];
		if (says) asked[LEADS_TO_HEADER.toLowerCase()] = says;
		const check = await listener.inject({
			method: "GET",
			url: CHECK_PATH,
			headers: {
				...asked,
				"x-forwarded-method": method,
				"x-forwarded-upgrade": headers.upgrade ?? "",
				"x-neo-uri": path,
			},
		});
		// Caddy goes on to the app for a 2xx only; anything else is the answer, as it came
		if (check.statusCode < 200 || check.statusCode > 299) return answer(check);
		const app = Object.fromEntries(
			IDENTITY.flatMap((name) => {
				const value = check.headers[name];
				return value ? [[name, String(value)]] : [];
			}),
		);
		const pass = check.headers["x-neo-jwt-assertion"];
		return {
			url,
			status: 200,
			headers: {},
			body: "the app",
			app,
			...(pass ? { pass: String(pass) } : {}),
		};
	}

	/** What the sign-in host's script sends: JSON, from that host's own page. */
	post(
		url: string,
		body: unknown,
		headers: Record<string, string> = {},
	): Promise<Answer> {
		return this.request(url, {
			method: "POST",
			body: typeof body === "string" ? body : JSON.stringify(body),
			headers: {
				"content-type": "application/json",
				origin: `https://${new URL(url).host}`,
				"sec-fetch-site": "same-origin",
				"sec-fetch-mode": "cors",
				"sec-fetch-dest": "empty",
				accept: "*/*",
				...headers,
			},
		});
	}

	/** A navigation: redirects followed, at most 20; the trail says where it went. */
	async go(url: string): Promise<Answer & { trail: string[] }> {
		const trail = [url];
		let site = "none";
		for (let hop = 0; hop < 20; hop++) {
			const answer = await this.request(trail.at(-1) as string, { site });
			const location = answer.headers.location;
			if (answer.status < 300 || answer.status > 399 || !location)
				return { ...answer, trail };
			const next = new URL(String(location), answer.url);
			site =
				next.host === new URL(answer.url).host ? "same-origin" : "same-site";
			trail.push(next.href);
		}
		throw new Error(`redirected 20 times: ${trail.join(" -> ")}`);
	}

	/** The href of the first link of a page with this label. */
	link(answer: Answer, label: string): string {
		const found = [
			...answer.body.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g),
		].find((m) => m[2] === label);
		if (!found) throw new Error(`no link "${label}" on ${answer.body}`);
		return new URL((found[1] as string).replaceAll("&amp;", "&"), answer.url)
			.href;
	}
}

export const at = (path: string) => `https://${LOGIN}${path}`;

/** What a test's authenticator does; `test/webauthn.ts` makes one (which the build cannot import). */
export interface Authenticator {
	register(
		options: PublicKeyCredentialCreationOptionsJSON,
		opts: { origin: string },
	): RegistrationResponseJSON;
	assert(
		options: PublicKeyCredentialRequestOptionsJSON,
		opts: { origin: string },
	): AuthenticationResponseJSON;
}

/** The invitation page's ceremony: the link is opened, a passkey is made and sent. Answers the last answer. */
export async function acceptInvitation(
	browser: Browser,
	secret: string,
	authenticator: Authenticator,
): Promise<Answer> {
	const options = await browser.post(at("/guest/invite/options"), { secret });
	if (options.status !== 200) return options;
	const made = JSON.parse(options.body);
	return browser.post(at("/guest/invite/register"), {
		secret,
		ceremony: made.ceremony,
		name: "Phone",
		response: authenticator.register(made.options, {
			origin: `https://${LOGIN}`,
		}),
	});
}

/** The passkey button of the sign-in host; `app`: the sign-in under way that the page was opened for. */
export async function passkeySignIn(
	browser: Browser,
	authenticator: Authenticator,
	app?: string,
): Promise<Answer> {
	const options = await browser.post(at("/guest/signin/options"), {});
	if (options.status !== 200) return options;
	const made = JSON.parse(options.body);
	return browser.post(at("/guest/signin"), {
		ceremony: made.ceremony,
		response: authenticator.assert(made.options, {
			origin: `https://${LOGIN}`,
		}),
		...(app === undefined ? {} : { app }),
	});
}
