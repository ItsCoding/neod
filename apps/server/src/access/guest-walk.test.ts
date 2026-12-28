import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createHost, type MockCaddy } from "@neo/host";
import {
	DEFAULT_GATEWAY_SETTINGS,
	FeatureId,
	type GatewayRoute,
	type RouteAuth,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import WebSocket from "ws";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { sessionOn } from "../../test/signin.js";
import { createSoftAuthenticator } from "../../test/webauthn.js";
import { createApp } from "../app.js";
import { saveClient } from "../app-login/clients.js";
import { giveAccess } from "../app-login/guest-access.js";
import { createGuests } from "../app-login/guests.js";
import { addStack } from "../app-login/test-harness.js";
import { createAuth } from "../auth/sessions.js";
import { BUNDLE } from "../claude-view/plugin/bundle.gen.js";
import { createJwtVerifier } from "../cloudflare/access-jwt.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	appPerson,
	audit,
	owner,
	publicHostname,
	setting,
	stackIp,
} from "../db/schema.js";
import { RouteStore } from "../gateway/routes.js";
import { createIngressApp } from "../ingress/app.js";
import { CLI_PATH } from "../memory/cli.js";
import { MEMORY_EXPORT_PATH } from "../memory/export.js";
import { MARKETPLACE_PATH, zipPath } from "../memory/plugin-package.js";
import { MEMORY_CONNECT_PATH } from "../memory/plugin-route.js";
import { MEMORY_DEVICE_NAMES, MEMORY_DEVICE_PATH } from "../memory/route.js";
import { appRouter } from "../routers/index.js";
import { SocketSignInApi } from "../signin-public/api-client.js";
import { createSignInServer } from "../signin-public/server.js";
import {
	type Credential,
	compare,
	type Reply,
	recordServers,
	type SeenRoute,
	serverFiles,
} from "./guest-walk.js";

// The walk: neod is built with every feature on, and every procedure and every route of every server it opens is asked
// twice, with what a guest of an app holds and with nothing. A guest gets exactly what a stranger gets, and a stranger
// gets nothing but what is listed below. Whoever adds a procedure, a route or a server meets this test.

const T0 = 1_800_000_000_000;
const PANEL = "neo.lab.example.net";
const LOGIN = "login.lab.example.net";
const APP = "immich.lab.example.net";
const OTHER = "grafana.lab.example.net";
const DESKTOP = "wiki.lab.example.net";
const HOME = "192.168.1.50";
/** A public name behind Cloudflare Access, of the stack `immich`. */
const PUBLIC = "share.example.com";
/** The public name of the sign-in for apps from outside. */
const SIGNIN = "signin.example.net";
const REPO = join(import.meta.dirname, "../../../..");

type Door =
	| "panel"
	| "sign-in"
	| "check"
	| "tunnel"
	| "drop-api"
	| "signin-api"
	| "signin-public";

/** A route that only the server behind this door has. */
const MARKS: Record<Door, string> = {
	panel: "/trpc/:path",
	"sign-in": "/continue",
	check: "/check",
	tunnel: "/hooks/git/:hookId",
	"drop-api": "/resolve",
	"signin-api": "/record/:model/:id",
	"signin-public": "/interaction/:uid",
};

/** Every source file that can open a socket: the door that walks it, or why there is nothing for a guest behind it. */
const SERVERS: Record<string, { door: Door } | { why: string }> = {
	"apps/server/src/app.ts": { door: "panel" },
	"apps/server/src/app-login/host.ts": { door: "sign-in" },
	"apps/server/src/desktop/listener.ts": { door: "check" },
	"apps/server/src/ingress/app.ts": { door: "tunnel" },
	"apps/server/src/drop/internal-api.ts": { door: "drop-api" },
	"apps/server/src/app-login/public/internal-api.ts": { door: "signin-api" },
	"apps/server/src/signin-public/server.ts": { door: "signin-public" },
	"apps/server/src/drop/public/server.ts": {
		why: "the public side of Drop, a process of its own: it holds no sign-in of neod and no database, and asks neod over the socket the drop-api door walks",
	},
	"apps/server/src/drop/files/server.ts": {
		why: "file operations of Drop on a unix socket for neod itself; it reads no cookie and no token",
	},
	"apps/server/src/claude-view/approval/listener.ts": {
		why: "a private unix socket per machine for one line from that machine's hook; no browser reaches it",
	},
	"apps/server/src/claude-view/bridge/server.ts": {
		why: "a private unix socket per machine for the mod's poll, with a token of its own; no browser reaches it",
	},
	"apps/server/src/claude-view/events-socket.ts": {
		why: "a private unix socket for the lines of a machine's hook; no browser reaches it",
	},
	"apps/server/src/claude-view/harness/live-evil.mjs": {
		why: "a stand-in for a try by hand; it is not part of the built server",
	},
	"apps/server/src/claude-view/harness/live-mod.mjs": {
		why: "a stand-in for a try by hand; it is not part of the built server",
	},
	"apps/server/src/helper/protocol.ts": {
		why: "the root helper's unix socket, reached by neod's own account only",
	},
	"apps/server/src/preboot/opener.ts": {
		why: "the root half of unlocking the system disk, in the initramfs before neod runs: a unix socket in a folder only root can enter; `preboot/imports.test.ts` keeps it to node and its own files, so it knows no sign-in of neod",
	},
	"apps/server/src/preboot/page-server.ts": {
		why: "the unlock page in the initramfs, a process of its own without database or sign-in of neod (`preboot/imports.test.ts`): it takes the volume's password or a one-time code and nothing else",
	},
	"apps/server/src/sleep/service.ts": {
		why: "two unix sockets for Caddy's gate of a sleeping stack and for the uninstaller; neither reads a cookie or a token",
	},
	"apps/server/src/sleep/signals.ts": {
		why: "receives the gateway's access lines as datagrams on loopback and answers nothing",
	},
	"apps/server/src/sleep/waker.ts": {
		why: "what Caddy asks about a sleeping stack, without cookie or credentials; it tells awake or not",
	},
	"apps/server/src/statelock/open.ts": {
		why: "the root half of unlocking an encrypted state folder, a process of its own that runs while neod does not",
	},
	"apps/server/src/statelock/web.ts": {
		why: "the lock page, a process of its own that runs while neod does not: it knows no sign-in, only the volume's password",
	},
	"packages/host/src/box/console-bridge.ts": {
		why: "a unix socket in a folder only neod can enter, for the screen of a machine on a second box",
	},
	"packages/host/src/real/lan.ts": {
		why: "sends wake and scan datagrams to the home network and serves nothing",
	},
	"packages/host/src/remote/askpass-channel.ts": {
		why: "a private unix socket that hands ssh the password of one connection; no browser reaches it",
	},
	"apps/server/src/memory/index/main.ts": {
		why: "Memory's search index, a process of its own without network or database, on a unix socket that only neod's account and root may open (`neo-memory.socket`); it reads no cookie and no token",
	},
};

/** The only procedures a stranger is answered on, with the status a call without input gets. */
const OPEN_PROCEDURES = new Map<string, number>([
	// signing in itself: nothing to be signed in with yet, and without input it is refused as such
	["auth.setup", 400],
	["auth.login", 400],
	["auth.loginTotp", 400],
	["auth.passkeyOptions", 200],
	["auth.loginPasskey", 400],
	["auth.approval", 400],
	// what the sign-in page needs to know before anybody is signed in
	["auth.status", 200],
	["auth.me", 200],
	["health.get", 200],
]);

/** Every route a stranger is answered on, and why that is right. */
const answers = (
	door: Door,
	status: number,
	methods: string,
	...urls: string[]
): Array<[string, number]> =>
	urls.flatMap((url) =>
		methods
			.split(" ")
			.map((method): [string, number] => [`${door} ${method} ${url}`, status]),
	);

const OPEN_ROUTES = new Map<string, number>([
	// whether neod runs, and which version
	...answers("panel", 200, "GET HEAD", "/healthz"),
	// the web app's own files and its page for every address it knows: the sign-in page among them
	...answers("panel", 200, "GET", "/*", "/no-such-address"),
	...answers("panel", 404, "HEAD", "/*"),
	...answers("panel", 404, "POST", "/no-such-address"),
	// kept free for a later provider: nothing is there for anybody
	...answers(
		"panel",
		404,
		"GET HEAD TRACE DELETE OPTIONS PATCH PUT POST QUERY",
		"/oidc/*",
	),
	// the setup of a new box: an open adoption's id and a proof are its own credential, and none is open
	...answers(
		"panel",
		404,
		"GET HEAD",
		"/api/boxes/setup/:id/script",
		"/api/boxes/setup/:id/release",
	),
	// refused by the method alone, before anything is read
	...answers(
		"panel",
		405,
		"HEAD",
		"/api/backups/download/:token",
		"/api/backups/takeout/report.csv",
	),
	// MCP and the inbox of Drop take POST only; a POST needs a token of its own
	...answers(
		"panel",
		405,
		"GET HEAD PUT PATCH DELETE OPTIONS",
		"/mcp",
		"/api/drop/inbox",
	),
	// Memory: what a computer fetches to be connected holds nothing secret, and its script is good only with a code of
	// "Add a computer"; all of it only on the private name, never through the tunnel
	...answers(
		"panel",
		200,
		"GET HEAD",
		`${MEMORY_CONNECT_PATH}/*`,
		MARKETPLACE_PATH,
		zipPath(BUNDLE.version),
	),
	// the neod command's files are open as the plugin's zip is; a source tree nobody built them in has none
	...answers("panel", 404, "GET HEAD", `${CLI_PATH}/:name`),
	// a computer's door takes POST only, with the computer's own token; `connect` takes a one-time code in the body
	...answers(
		"panel",
		405,
		"GET HEAD PUT PATCH DELETE OPTIONS",
		...MEMORY_DEVICE_NAMES.map((name) => `${MEMORY_DEVICE_PATH}/${name}`),
	),
	...answers("panel", 400, "POST", `${MEMORY_DEVICE_PATH}/connect`),
	// the export is fetched with a GET only
	...answers("panel", 405, "HEAD", `${MEMORY_EXPORT_PATH}/:ticket`),
	...answers("tunnel", 404, "GET POST", "/no-such-address"),
	// Drop's public side asks neod: the public name of Drop, and a link's own token and password
	...answers("drop-api", 200, "GET HEAD", "/config"),
	...answers("drop-api", 400, "POST", "/resolve"),
	// everything else needs the grant of a link and is the same "not found" without one
	...answers(
		"drop-api",
		404,
		"POST",
		"/upload/begin",
		"/upload/:id/commit",
		"/upload/:id/abort",
		"/room/join",
		"/room/post",
		"/room/presence",
		"/room/signal",
		"/room/direct",
		"/no-such-address",
	),
	...answers("drop-api", 404, "PUT", "/upload/:id/chunk"),
	...answers(
		"drop-api",
		404,
		"GET HEAD",
		"/upload/:id/status",
		"/link",
		"/item/:id/view",
		"/item/:id/content",
		"/item/:id/zip",
		"/room/view",
		"/room/zip",
		"/room/events",
	),
	...answers("drop-api", 404, "GET", "/no-such-address"),
	// The door of the public sign-in is a unix socket only its service's group can open: being able to connect is the
	// right to ask, and nothing a browser sends is read. A made-up id is not found, a made-up shape refused.
	...answers("signin-api", 200, "GET", "/config"),
	...answers("signin-api", 404, "GET", "/client/:id", "/account/:id"),
	...answers("signin-api", 400, "PUT DELETE GET", "/record/:model/:id"),
	...answers("signin-api", 400, "GET", "/record/:model/by-uid/:uid"),
	...answers("signin-api", 400, "POST", "/record/:model/:id/consume"),
	...answers("signin-api", 204, "DELETE", "/grant/:id"),
	...answers(
		"signin-api",
		400,
		"POST",
		"/passkey/options",
		"/passkey/verify",
		"/signed-in",
		"/event",
	),
	...answers("signin-api", 404, "GET POST", "/no-such-address"),
	// the public sign-in: what a provider publishes, its script, the page that says what this is, and refused requests
	...answers(
		"signin-public",
		200,
		"GET",
		"/.well-known/openid-configuration",
		"/jwks",
		"/signin.js",
		"/",
	),
	...answers("signin-public", 400, "GET", "/authorize"),
	...answers("signin-public", 400, "POST", "/userinfo"),
	...answers("signin-public", 404, "GET POST", "/no-such-address"),
	// a sign-in that nobody started leads to "this link has expired"
	...answers("sign-in", 400, "GET", "/start", "/continue", "/back"),
	// the public keys an app checks the pass with
	...answers("sign-in", 200, "GET", "/.well-known/jwks.json"),
	// the invitation page, whose secret only its script reads, and that script
	...answers("sign-in", 200, "GET", "/invite", "/guest.js"),
	...answers("sign-in", 404, "GET POST", "/no-such-address"),
]);

/**
 * Websockets that open for a stranger only to refuse: the upgrade answers 101, and the socket is closed with a code at
 * once. What is sent before that is the refusal, the same for a guest.
 */
const OPEN_SOCKETS = new Map<string, number>([
	["/ws/terminal/:sessionId", 101],
	["/ws/console/:name", 101],
]);

/** The sign-in host's routes: `same` answers a guest as a stranger, `own` is a guest's own and has a test of its own. */
const SIGN_IN_ROUTES = new Map<string, "same" | "own">([
	["GET /start", "same"],
	["GET /continue", "same"],
	["GET /back", "same"],
	["GET /.well-known/jwks.json", "same"],
	// the guests' part: what it does with a guest's own cookie is in `app-login/guest-host.test.ts`
	["GET /", "own"],
	["GET /signout", "own"],
	["GET /invite", "same"],
	["GET /guest.js", "same"],
	["POST /guest/invite/open", "own"],
	["POST /guest/invite/options", "own"],
	["POST /guest/invite/register", "own"],
	["POST /guest/signin/options", "own"],
	["POST /guest/signin", "own"],
	["POST /guest/signout", "own"],
	["POST /guest/passkey/remove", "own"],
	["POST /guest/app-signout", "own"],
]);

const cleanup: Array<() => unknown> = [];
let db: Db;
let app: FastifyInstance;
let port: number;
let csrf: ReturnType<typeof createCsrf>;
let doors: Record<Door, { app: FastifyInstance; routes: SeenRoute[] }>;
let built: Array<{ app: FastifyInstance; routes: SeenRoute[] }>;
let credentials: Credential[];
let ids: { route: string };
/** What the real guest holds. */
let guest: Held;
let fake: FakeCloudflare;
/** By host: what the route Caddy was given says of itself. Caddy writes it on every check, over a visitor's own. */
let says: ReadonlyMap<string, string>;

/** Without it neod lets nobody through an address with a sign-in, and every refusal below would mean nothing. */
async function saidByCaddy(
	caddy: MockCaddy,
	hosts: readonly string[],
): Promise<Map<string, string>> {
	for (let i = 0; i < 400; i++) {
		const config = (await caddy.config()) as {
			apps?: {
				http?: {
					servers?: Record<
						string,
						{ routes?: { match?: { host?: string[] }[] }[] }
					>;
				};
			};
		} | null;
		const found = new Map<string, string>();
		for (const server of Object.values(config?.apps?.http?.servers ?? {}))
			for (const entry of server.routes ?? []) {
				const host = entry.match?.[0]?.host?.[0];
				const said = /"X-Neo-Leads-To":\["([^"]+)"\]/.exec(
					JSON.stringify(entry),
				)?.[1];
				if (host && said && !found.has(host)) found.set(host, said);
			}
		if (hosts.every((host) => found.has(host))) return found;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error("Caddy was not given every route with a sign-in");
}

const token = () => randomBytes(32).toString("base64url");

/** `name=value` of the one cookie of an answer whose name starts so. */
function cookiePair(
	answer: { headers: Record<string, unknown> },
	start: string,
): string {
	const line = [answer.headers["set-cookie"] ?? []]
		.flat()
		.map(String)
		.find((c) => c.startsWith(start));
	const pair = line?.split(";")[0] ?? "";
	if (!pair.split("=")[1]) throw new Error(`no cookie ${start}`);
	return pair;
}

/**
 * A guest as the owner makes one, given the address of `immich`: they accept the invitation with a passkey on the sign-in
 * host, and open the app from there. What they then hold is real: their cookie, the app's grant and its signed pass.
 */
async function realGuest(route: GatewayRoute): Promise<Held> {
	const guests = createGuests(db, () => T0);
	const { id, secret } = guests.add(
		{ name: "Robin", email: "robin@example.com", shortName: "robin" },
		{},
	);
	giveAccess(db, T0, id, route, {});
	const authenticator = createSoftAuthenticator();
	const post = (url: string, payload: object, cookie?: string) =>
		doors["sign-in"].app.inject({
			method: "POST",
			url,
			headers: {
				...signInHeaders(null),
				origin: `https://${LOGIN}`,
				"sec-fetch-mode": "cors",
				"sec-fetch-dest": "empty",
				"sec-fetch-site": "same-origin",
				...(cookie ? { cookie } : {}),
			},
			payload,
		});
	const options = await post("/guest/invite/options", { secret });
	const made = options.json();
	const registered = await post(
		"/guest/invite/register",
		{
			secret,
			ceremony: made.ceremony,
			name: "Phone",
			response: authenticator.register(made.options, {
				origin: `https://${LOGIN}`,
			}),
		},
		cookiePair(options, "__Host-neo_gcer_"),
	);
	expect(registered.statusCode, registered.body).toBe(200);
	const session = cookiePair(registered, "__Host-neo_guest=");

	// the way into the app: its host, the sign-in host, back to its host
	const asked = await doors.check.app.inject({
		method: "GET",
		url: "/check/address",
		headers: asCaddy(APP, "GET", true),
	});
	const start = new URL(String(asked.headers.location));
	const started = await doors["sign-in"].app.inject({
		method: "GET",
		url: `${start.pathname}${start.search}`,
		headers: { ...signInHeaders(null), cookie: session },
	});
	const callback = new URL(String(started.headers.location));
	const back = await doors.check.app.inject({
		method: "GET",
		url: `${callback.pathname}${callback.search}`,
		headers: {
			...asCaddy(callback.host, "GET", true),
			cookie: cookiePair(asked, "__Host-neo_login"),
		},
	});
	const grant = cookiePair(back, "__Host-neo_svc=");
	const checked = await doors.check.app.inject({
		method: "GET",
		url: "/check/address",
		headers: { ...asCaddy(APP, "GET", true), cookie: grant },
	});
	expect(checked.statusCode, checked.body).toBe(204);
	const pass = String(checked.headers["x-neo-jwt-assertion"] ?? "");
	expect(pass).not.toBe("");
	const value = (pair: string) => pair.slice(pair.indexOf("=") + 1);
	return { session: value(session), grant: value(grant), pass };
}

/** Whether these headers carry the app's grant as the app's host reads it. */
const holdsGrant = (credential: Credential | null): boolean =>
	credential?.headers.cookie?.includes(`__Host-neo_svc=${guest.grant}`) ??
	false;

/** Each way of holding a sign-in, next to the same way with values nobody was given. */
function paired(real: Held): Credential[] {
	const forged = held({ session: token(), grant: token(), pass: token() });
	return held(real).map((credential, i) => ({
		...credential,
		forged: (forged[i] as Credential).headers,
	}));
}

interface Held {
	session: string;
	grant: string;
	pass: string;
}

/** Everywhere somebody could put what a guest holds. */
function held({ session, grant, pass }: Held): Credential[] {
	const asSession = (value: string) => ({
		cookie: `__Host-neo_session=${value}; neo_session=${value}`,
		"x-neo-csrf": csrf.token(value),
	});
	return [
		{
			name: "the guest cookie",
			headers: { cookie: `__Host-neo_guest=${session}` },
		},
		{ name: "the guest token as a panel session", headers: asSession(session) },
		{
			name: "the guest token as bearer",
			headers: { authorization: `Bearer ${session}` },
		},
		{
			name: "the app grant",
			headers: { cookie: `__Host-neo_svc=${grant}` },
		},
		{ name: "the app grant as a panel session", headers: asSession(grant) },
		{
			name: "the app grant as bearer",
			headers: { authorization: `Bearer ${grant}` },
		},
		{
			name: "the app pass as bearer",
			headers: { authorization: `Bearer ${pass}` },
		},
		{
			name: "the app pass as neod's header",
			headers: { "x-neo-jwt-assertion": pass },
		},
		{
			name: "the app pass as Cloudflare's header",
			headers: { "cf-access-jwt-assertion": pass },
		},
		{ name: "the app pass as a panel session", headers: asSession(pass) },
		{
			name: "everything at once",
			headers: {
				cookie: `__Host-neo_guest=${session}; __Host-neo_session=${session}; neo_session=${session}; __Host-neo_svc=${grant}`,
				"x-neo-csrf": csrf.token(session),
				authorization: `Bearer ${pass}`,
				"x-neo-jwt-assertion": pass,
				"cf-access-jwt-assertion": pass,
			},
		},
	];
}

beforeAll(async () => {
	const dir = mkdtempSync(join(tmpdir(), "neo-walk-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const webDist = join(dir, "web");
	mkdirSync(webDist);
	writeFileSync(join(webDist, "index.html"), "<html></html>");
	db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.insert(setting)
		.values({
			key: "gateway",
			value: {
				...DEFAULT_GATEWAY_SETTINGS,
				names: { base: "example.net", sub: "lab" },
				issuer: "internal",
			},
			updatedAt: T0,
		})
		.run();
	db.insert(owner)
		.values({ id: "owner", passwordHash: "x", createdAt: T0 })
		.run();
	db.update(appPerson)
		.set({ shortName: "sam", email: "sam@example.com", updatedAt: T0 })
		.where(eq(appPerson.kind, "owner"))
		.run();
	csrf = createCsrf(db, T0);
	const dataKey = randomBytes(32);
	// Addresses of machines: neod's own start takes the routes of stacks that were never deployed. A stack is there all
	// the same, so that the routes which name one find it.
	addStack(db, "immich");
	const routes = new RouteStore(db, () => T0);
	const machine = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
	const address = (n: number, label: string, auth: RouteAuth) =>
		routes.put({
			owner: { kind: "machine", uuid: machine(n) },
			label,
			upstream: {
				host: "192.168.1.60",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			access: { kind: "any" },
			auth,
		});
	const immich = address(1, "immich", "login");
	address(2, "grafana", "login");
	address(3, "wiki", "neo");
	const policy = {
		require: "session" as const,
		tellApp: true,
		skipLan: false,
		openPaths: [],
	};
	const clientOfMachine = (n: number, name: string) =>
		saveClient(
			db,
			T0,
			{ kind: "machine", uuid: machine(n) },
			// neod cannot see a machine's ports: the owner's word stands for them
			{ name, policy, enabled: true, portsConfirmed: true },
		);
	clientOfMachine(1, "Immich");
	clientOfMachine(2, "Grafana");
	ids = { route: immich.id };
	publicName();

	const recorder = recordServers();
	cleanup.push(() => recorder.stop());
	const host = createHost({ NEO_HOST: "mock" });
	app = await createApp({
		db,
		auth: createAuth(db, { now: () => T0, dataKey }),
		host,
		clock: () => T0,
		dataKey,
		config: {
			port: 8080,
			origins: [`https://${PANEL}`],
			features: [...FeatureId.options],
			version: "9.9.9",
			cookieSecure: "auto",
			webDist,
		},
		gateway: {
			issuer: "internal",
			tokenFile: join(dir, "token"),
			debounceMs: 1,
			probe: async () => null,
		},
		desktop: { svcAuth: { socket: join(dir, "svc.sock") } },
		appLogin: { socket: join(dir, "login.sock") },
		drop: { dir: join(dir, "drop"), apiSocket: join(dir, "drop.sock") },
		// with a folder, so that Memory's routes are there to be walked
		memory: { dir: join(dir, "memory") },
		signIn: {
			apiSocket: join(dir, "signin.sock"),
			hostname: () => SIGNIN,
		},
		git: { ingress: { port: 0 } },
	});
	cleanup.push(() => app.close());
	await app.ready();
	await app.listen({ port: 0, host: "127.0.0.1" });
	port = (app.server.address() as AddressInfo).port;
	// the public part of the sign-in from outside is a process of its own: here it runs on neod's socket
	const signInApi = new SocketSignInApi(join(dir, "signin.sock"));
	const outside = await createSignInServer({
		api: signInApi,
		trustForwardedFrom: "loopback",
	});
	cleanup.push(async () => {
		await outside.close();
		signInApi.close();
	});
	await outside.ready();
	recorder.stop();
	built = recorder.instances();
	doors = Object.fromEntries(
		Object.entries(MARKS).map(([door, mark]) => [
			door,
			built.find((s) => s.routes.some((r) => r.url === mark)),
		]),
	) as typeof doors;
	says = await saidByCaddy(host.caddy as MockCaddy, [APP, OTHER, PUBLIC]);
	guest = await realGuest(immich);
	credentials = paired(guest);
	fake = await startFakeCloudflare({ tokens: { x: {} } });
	cleanup.push(() => fake.close());
}, 120_000);

afterAll(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
}, 60_000);

let asked = 0;
/** A home address of its own for every request, so that no limit per address decides an answer. */
const home = () => `192.168.1.${20 + (asked++ % 200)}`;

/**
 * What a browser sends to the panel, as Caddy writes it on: nothing is refused for its host, origin or network, and what
 * answers only on the home names (MCP, the inbox of Drop) does.
 */
const panelHeaders = (credential: Credential | null) => ({
	host: PANEL,
	origin: `https://${PANEL}`,
	"x-neo-listener": "internal",
	"x-forwarded-proto": "https",
	"x-forwarded-for": home(),
	...credential?.headers,
});

/** Parts of an answer that differ from one call to the next by nature. */
const steady = (body: string) =>
	body.replace(/"challenge":"[A-Za-z0-9_-]+"/g, '"challenge":""');

const procedures = Object.entries(
	(
		appRouter as unknown as {
			_def: { procedures: Record<string, { _def: { type: string } }> };
		}
	)._def.procedures,
).map(([path, p]) => ({ path, type: p._def.type }));

async function callProcedure(
	{ path, type }: { path: string; type: string },
	credential: Credential | null,
): Promise<Reply> {
	const post = type === "mutation";
	const answer = await app.inject({
		method: post ? "POST" : "GET",
		url: `/trpc/${path}`,
		remoteAddress: "127.0.0.1",
		headers: {
			...panelHeaders(credential),
			...(post ? { "content-type": "application/json" } : {}),
		},
		...(post ? { payload: "{}" } : {}),
	});
	const stream = String(answer.headers["content-type"]).startsWith(
		"text/event-stream",
	);
	return {
		status: stream ? streamStatus(answer.body) : answer.statusCode,
		body: steady(answer.body),
	};
}

/**
 * A subscription asked over HTTP answers 200 and puts a refusal into the stream. Its status is that refusal's, when the
 * stream holds a refusal and no data.
 */
function streamStatus(body: string): number {
	const events = [...body.matchAll(/^event: (.+)$/gm)].map((m) => m[1]);
	const refusal = /^event: serialized-error\ndata: (.*)$/m.exec(body)?.[1];
	const data = body
		.split("\n\n")
		.some((part) => part.startsWith("data: ") && !part.startsWith("data: {}"));
	if (!refusal || data || events.some((e) => e === "message")) return 200;
	return (
		(JSON.parse(refusal) as { data?: { httpStatus?: number } }).data
			?.httpStatus ?? 200
	);
}

const PARAMS: Record<string, () => string> = {
	routeId: () => ids.route,
	// stack and container names
	id: () => "immich",
	name: () => "immich",
};

const filled = (url: string) =>
	url
		.replace(/:([A-Za-z]+)/g, (_, name: string) => PARAMS[name]?.() ?? "x")
		.replace(/\*$/, "x");

/** Bodies for a route that changes something: the first the route reads at all is the one it is asked with. */
const BODIES: Array<{ type: string; payload: string }> = [
	{ type: "application/json", payload: "{}" },
	{ type: "application/octet-stream", payload: "x" },
	{ type: "multipart/form-data; boundary=x", payload: "--x--\r\n" },
];

const walkedRoutes = new Set<string>();

/** `compare` on one route of an instance, asked with `base` and each credential's own headers on top. */
async function walkRoute(
	door: Door,
	target: FastifyInstance,
	method: string,
	url: string,
	base: (credential: Credential | null) => Record<string, string>,
): Promise<string[]> {
	const ask = async (
		credential: Credential | null,
		body: (typeof BODIES)[number] | null,
	): Promise<Reply> => {
		const answer = await target.inject({
			method: method as "GET",
			url: filled(url),
			remoteAddress: "127.0.0.1",
			headers: {
				...base(credential),
				...(body ? { "content-type": body.type } : {}),
			},
			...(body ? { payload: body.payload } : {}),
		});
		return { status: answer.statusCode, body: steady(answer.body) };
	};
	let body: (typeof BODIES)[number] | null = null;
	if (method !== "GET" && method !== "HEAD") {
		body = BODIES[0] as (typeof BODIES)[number];
		for (const tried of BODIES) {
			const { status } = await ask(null, tried);
			if (status !== 406 && status !== 415) {
				body = tried;
				break;
			}
		}
	}
	walkedRoutes.add(`${door} ${method} ${url}`);
	return compare(
		`${door} ${method} ${url}`,
		(credential) => ask(credential, body),
		credentials,
		OPEN_ROUTES,
	);
}

/** The routes of a door that a plain request reaches, and one address it does not have. */
const plainRoutes = (door: Door) => [
	...doors[door].routes.filter((r) => !r.websocket && r.url !== "/trpc/:path"),
	{ method: "GET", url: "/no-such-address", websocket: false },
	{ method: "POST", url: "/no-such-address", websocket: false },
];

/** Opens a websocket; the status is 101 when it opened. */
function upgrade(
	path: string,
	headers: Record<string, string>,
	target = port,
): Promise<{
	status: number;
	socket?: WebSocket;
	seen: { frames: string[]; closed: Promise<number> };
}> {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(`ws://127.0.0.1:${target}${path}`, {
			headers,
		});
		// listened for from the start: a socket that is refused may speak and close at once
		const frames: string[] = [];
		socket.on("message", (data) => frames.push(String(data)));
		const seen = {
			frames,
			closed: new Promise<number>((done) => socket.on("close", done)),
		};
		const timer = setTimeout(
			() => reject(new Error(`no answer to the upgrade of ${path}`)),
			5_000,
		);
		const done = (status: number, open?: WebSocket) => {
			clearTimeout(timer);
			resolve({ status, seen, ...(open ? { socket: open } : {}) });
		};
		socket.on("open", () => done(101, socket));
		socket.on("unexpected-response", (request, response) => {
			done(response.statusCode ?? 0);
			request.destroy();
		});
		socket.on("error", () => done(0));
	});
}

/**
 * What a websocket gives: the status of the upgrade and, when it opened, what was sent and the code it was closed with
 * (`null`: still open after two seconds).
 */
async function opened(
	path: string,
	headers: Record<string, string>,
): Promise<Reply> {
	const { status, socket, seen } = await upgrade(path, headers);
	if (!socket) return { status, body: "" };
	const closed = await Promise.race([
		seen.closed,
		new Promise<null>((resolve) => setTimeout(resolve, 2_000, null)),
	]);
	socket.terminate();
	return { status, body: JSON.stringify({ code: closed, sent: seen.frames }) };
}

/** A public name behind Cloudflare Access, as the Cloudflare side hands it to the gateway. */
function publicName() {
	const upstream = {
		host: "172.30.1.2",
		port: 80,
		scheme: "http" as const,
		tlsInsecure: false,
	};
	db.insert(stackIp)
		.values({ stackId: "immich", service: "web", ip: upstream.host })
		.run();
	db.insert(publicHostname)
		.values({
			id: "h1",
			kind: "stack",
			stackId: "immich",
			hostname: PUBLIC,
			zone: "example.com",
			service: "web",
			port: upstream.port,
			access: { mode: "access", emails: ["robin@example.com"] },
			createdAt: T0,
		})
		.run();
	db.insert(setting)
		.values({
			key: "gateway.tunnel",
			value: {
				input: {
					port: 8444,
					ingressPort: 8091,
					hooksHostname: null,
					panelHostname: null,
					routes: [
						{
							host: PUBLIC,
							to: { kind: "upstream", upstream },
							pathPrefix: null,
							cloudflareAccess: true,
							check: { tellApp: false },
						},
					],
				},
			},
			updatedAt: T0,
		})
		.run();
}

/** The check's request, as Caddy writes it for the host of an app. */
const asCaddy = (host: string, method: string, page: boolean) => ({
	...(says.has(host) ? { "x-neo-leads-to": says.get(host) as string } : {}),
	"x-neo-listener": "svc-auth",
	"x-forwarded-host": host,
	"x-forwarded-for": HOME,
	"x-forwarded-method": method,
	"x-forwarded-upgrade": "",
	"x-neo-uri": "/",
	...(page
		? {
				"sec-fetch-mode": "navigate",
				"sec-fetch-dest": "document",
				"sec-fetch-site": "none",
				accept: "text/html",
			}
		: { "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" }),
});

const signInHeaders = (credential: Credential | null) => ({
	host: LOGIN,
	"x-neo-listener": "app-login",
	"x-forwarded-for": HOME,
	"sec-fetch-mode": "navigate",
	"sec-fetch-dest": "document",
	...credential?.headers,
});

const sourceFiles = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
			? [path]
			: [];
	});

describe("the walk's own tools", () => {
	const toys: Array<() => unknown> = [];
	afterEach(async () => {
		for (const fn of toys.splice(0).reverse()) await fn();
	});

	test("the walk reports a server that answers a guest", async () => {
		const recorder = recordServers();
		toys.push(() => recorder.stop());
		const toy = fastify();
		toys.push(() => toy.close());
		toy.get("/mine", async (request, reply) =>
			request.headers.cookie === "__Host-neo_guest=yes"
				? "hello"
				: reply.code(401).send("no"),
		);
		toy.get("/page", async () => "for anybody");
		await toy.ready();
		const seen = recorder.instances().find((s) => s.app === toy);
		const findings: string[] = [];
		for (const route of seen?.routes ?? []) {
			if (route.method !== "GET") continue;
			findings.push(
				...(await compare(
					`${route.method} ${route.url}`,
					async (credential) => {
						const answer = await toy.inject({
							method: "GET",
							url: route.url,
							headers: credential?.headers ?? {},
						});
						return { status: answer.statusCode, body: answer.body };
					},
					[{ name: "guest", headers: { cookie: "__Host-neo_guest=yes" } }],
					new Map(),
				)),
			);
		}
		expect(findings).toEqual([
			"GET /mine: guest got 200, a stranger 401",
			"GET /page: a stranger is answered 200",
		]);
	});

	test("a made-up value may be refused in its own way, a held one only like it", async () => {
		const ask = async (credential: Credential | null): Promise<Reply> => {
			const given = credential?.headers.authorization;
			if (given === undefined) return { status: 401, body: "sign in" };
			return given === "Bearer known"
				? { status: 403, body: "not for you" }
				: { status: 403, body: "not from here" };
		};
		const bearer = (value: string) => ({
			name: value,
			headers: { authorization: `Bearer ${value}` },
			forged: { authorization: "Bearer made-up" },
		});
		expect(
			await compare("x", ask, [bearer("other"), bearer("known")], new Map()),
		).toEqual(["x: known got 403, a stranger 401"]);
	});
});

describe("a guest is never the owner", () => {
	test("every server in the source is known", () => {
		expect(serverFiles(REPO)).toEqual(Object.keys(SERVERS).sort());
		for (const [file, known] of Object.entries(SERVERS))
			if ("why" in known) expect(known.why, file).not.toBe("");
	});

	test("every server neod builds is walked", () => {
		const walked = Object.values(SERVERS).flatMap((known) =>
			"door" in known ? [known.door] : [],
		);
		expect(walked.sort()).toEqual(Object.keys(MARKS).sort());
		for (const door of walked) expect(doors[door], door).toBeDefined();
		for (const server of built)
			expect(
				walked.filter((door) => doors[door].app === server.app),
				server.routes.map((r) => r.url).join(" "),
			).toHaveLength(1);
	});

	test("every procedure answers a guest as it answers a stranger", async () => {
		expect(procedures.length).toBeGreaterThan(300);
		// the walk takes them from the router: the newest of Memory's are among them
		for (const path of [
			"memory.computers.countNow",
			"memory.computers.notSame",
			"memory.computers.links",
			"memory.computers.preview",
			"memory.imports.claudeMem.facts",
			"memory.imports.claudeMem.drawFacts",
			"memory.imports.claudeMem.stopFacts",
			"memory.imports.reminder",
			"memory.imports.setReminder",
			"memory.imports.reminderDone",
			"memory.map",
			"memory.writing.set",
			"memory.writing.runNow",
			"memory.writing.runs",
			"memory.check.list",
			"memory.check.dismiss",
			"memory.pages.section",
			"memory.pages.get",
			"memory.pages.history",
			"memory.pages.remove",
			"notes.db.todos",
			"notes.mentions.naming",
		])
			expect(procedures.map((p) => p.path)).toContain(path);
		const findings: string[] = [];
		for (const procedure of procedures)
			findings.push(
				...(await compare(
					procedure.path,
					(credential) => callProcedure(procedure, credential),
					credentials,
					OPEN_PROCEDURES,
				)),
			);
		expect(findings).toEqual([]);
	}, 600_000);

	test("and over the websocket", async () => {
		const findings: string[] = [];
		for (const credential of [null, ...credentials]) {
			const name = credential?.name ?? "a stranger";
			const { status, socket } = await upgrade(
				"/trpc",
				panelHeaders(credential),
			);
			// the socket itself opens for anybody: every call on it is judged
			expect(status, name).toBe(101);
			if (!socket) continue;
			const open = new Map(procedures.map((p, id) => [id, p]));
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 15_000);
				socket.on("message", (data) => {
					const text = String(data);
					if (!text.startsWith("{")) return;
					const message = JSON.parse(text) as {
						id: number;
						result?: unknown;
						error?: { data?: { httpStatus?: number } };
					};
					const procedure = procedures[message.id];
					if (!procedure) return;
					open.delete(message.id);
					const refused = [401, 403].includes(
						message.error?.data?.httpStatus ?? 0,
					);
					if (!refused && !OPEN_PROCEDURES.has(procedure.path))
						findings.push(`${procedure.path}: ${name} got ${text}`);
					if (open.size === 0) {
						clearTimeout(timer);
						resolve();
					}
				});
				for (const [id, { path, type }] of procedures.entries())
					socket.send(JSON.stringify({ id, method: type, params: { path } }));
			});
			socket.terminate();
			for (const { path } of open.values())
				findings.push(`${path}: ${name} got no answer`);
		}
		expect(findings).toEqual([]);
	}, 600_000);

	test("every route of every door", async () => {
		const findings: string[] = [];
		for (const { method, url } of plainRoutes("panel"))
			findings.push(
				...(await walkRoute("panel", app, method, url, panelHeaders)),
			);
		for (const { method, url } of plainRoutes("tunnel"))
			findings.push(
				...(await walkRoute(
					"tunnel",
					doors.tunnel.app,
					method,
					url,
					(credential) => ({
						...panelHeaders(credential),
						"x-neo-listener": "tunnel",
						"x-forwarded-for": "198.51.100.7",
					}),
				)),
			);
		for (const { method, url } of plainRoutes("drop-api"))
			findings.push(
				...(await walkRoute(
					"drop-api",
					doors["drop-api"].app,
					method,
					url,
					(credential) => ({ ...credential?.headers }),
				)),
			);
		for (const { method, url } of plainRoutes("signin-api"))
			findings.push(
				...(await walkRoute(
					"signin-api",
					doors["signin-api"].app,
					method,
					url,
					(credential) => ({ ...credential?.headers }),
				)),
			);
		for (const { method, url } of plainRoutes("signin-public"))
			findings.push(
				...(await walkRoute(
					"signin-public",
					doors["signin-public"].app,
					method,
					url,
					(credential) => ({
						host: SIGNIN,
						"x-forwarded-for": home(),
						...credential?.headers,
					}),
				)),
			);
		for (const { method, url } of plainRoutes("sign-in")) {
			if (url !== "/no-such-address") {
				const kind = SIGN_IN_ROUTES.get(`${method} ${url}`);
				if (!kind)
					findings.push(`sign-in ${method} ${url}: not in SIGN_IN_ROUTES`);
				if (kind !== "same") continue;
			}
			findings.push(
				...(await walkRoute(
					"sign-in",
					doors["sign-in"].app,
					method,
					url,
					signInHeaders,
				)),
			);
		}
		expect(findings).toEqual([]);
		// an entry for a route that is gone would open the next route of that name unseen
		expect(
			[...OPEN_ROUTES.keys()].filter((name) => !walkedRoutes.has(name)),
		).toEqual([]);
		// the walk really came to Memory: its computers' door, its export, its import and its plugin
		for (const route of [
			"panel POST /api/memory/device/rows",
			"panel POST /api/memory/device/notes",
			"panel POST /api/memory/device/import",
			"panel PUT /api/memory/import",
			"panel GET /api/memory/export/:ticket",
		])
			expect([...walkedRoutes]).toContain(route);
	}, 600_000);

	test("the check opens nothing a guest was not given", async () => {
		// the addresses with a sign-in do ask for it here: otherwise every answer below would be a plain refusal
		for (const [host, url, status] of [
			[APP, "/check/address", 302],
			[OTHER, "/check/address", 302],
			[DESKTOP, "/check/address", 401],
			// past the hold to the question about Cloudflare's pass, which is not set up here (`public-gate.test.ts`)
			[PUBLIC, "/check/public", 403],
		] as const) {
			const answer = await doors.check.app.inject({
				method: "GET",
				url,
				headers: asCaddy(host, "GET", true),
			});
			expect(answer.statusCode, host).toBe(status);
		}
		expect(
			db.select({ action: audit.action }).from(audit).all(),
		).toContainEqual({ action: "app-login.refused public-unready" });
		const findings: string[] = [];
		// signing in as a stranger starts ends in a redirect with an id of its own each time: only the status is equal
		for (const host of [APP, OTHER, DESKTOP, PANEL, PUBLIC])
			for (const { method, url } of plainRoutes("check"))
				for (const page of [true, false]) {
					const ask = async (credential: Credential | null) => {
						const answer = await doors.check.app.inject({
							method: method as "GET",
							url: filled(url),
							headers: {
								...asCaddy(host, method, page),
								...credential?.headers,
							},
						});
						const cookies = [answer.headers["set-cookie"] ?? []].flat();
						return {
							answer,
							given:
								Object.keys(answer.headers).some(
									(h) => h.startsWith("remote-") || h === "x-neo-jwt-assertion",
								) || cookies.some((c) => /^__Host-neo_svc=[^;]/.test(c)),
						};
					};
					const stranger = await ask(null);
					for (const credential of [null, ...credentials]) {
						// the app they were given, held with its grant, is theirs: the next test asks that
						if (host === APP && holdsGrant(credential)) continue;
						const { answer, given } = await ask(credential);
						const where = `check ${method} ${url} on ${host}${page ? " (page)" : ""}: ${credential?.name ?? "a stranger"}`;
						// never a yes of the check itself; the host's sign-out page is a page of neod for anybody
						if ((url.startsWith("/check") && answer.statusCode < 300) || given)
							findings.push(`${where} got in (${answer.statusCode})`);
						if (
							answer.statusCode !== stranger.answer.statusCode ||
							answer.body !== stranger.answer.body
						)
							findings.push(
								`${where} got ${answer.statusCode}, a stranger ${stranger.answer.statusCode}`,
							);
					}
				}
		expect(findings).toEqual([]);
	}, 600_000);

	test("what a guest really holds opens their app and nothing else", async () => {
		const holding = credentials.filter(holdsGrant);
		expect(holding.map((c) => c.name)).toEqual([
			"the app grant",
			"everything at once",
		]);
		for (const credential of holding)
			for (const [host, opens] of [
				[APP, true],
				[OTHER, false],
				[DESKTOP, false],
				[PANEL, false],
				[PUBLIC, false],
			] as const) {
				const answer = await doors.check.app.inject({
					method: "GET",
					url: host === PUBLIC ? "/check/public" : "/check/address",
					headers: { ...asCaddy(host, "GET", true), ...credential.headers },
				});
				const where = `${credential.name} on ${host}`;
				if (!opens) {
					expect(answer.statusCode, where).toBeGreaterThanOrEqual(300);
					expect(answer.headers["remote-user"], where).toBeUndefined();
					continue;
				}
				expect(answer.statusCode, where).toBe(204);
				expect(answer.headers["remote-user"], where).toBe("robin");
				expect(answer.headers["remote-groups"], where).toBe("guest");
			}
	});

	test("only app-login reads a guest's cookie", () => {
		const names = /\bGUEST_COOKIE\b|__Host-neo_guest/;
		const table = /\bappSession\b/;
		const found: string[] = [];
		for (const file of sourceFiles(join(REPO, "apps/server/src"))) {
			const at = relative(join(REPO, "apps/server/src"), file);
			if (at.startsWith("app-login/") || at.startsWith("access/guest-walk"))
				continue;
			const text = readFileSync(file, "utf8");
			if (names.test(text)) found.push(`${at}: the cookie`);
			// the tables, the end of all sign-ins, and the grants, which ask whether a guest's sign-in still lives
			if (
				table.test(text) &&
				!at.startsWith("db/") &&
				at !== "auth/sign-outs.ts" &&
				at !== "desktop/grant-store.ts"
			)
				found.push(`${at}: the sessions`);
		}
		expect(found).toEqual([]);
	});

	test("the tunnel's published panel takes no pass of a guest", async () => {
		const audience = "p".repeat(64);
		const verifier = createJwtVerifier({
			teamDomain: `${fake.team}.cloudflareaccess.com`,
			certsUrl: fake.certs,
			cooldownMs: 0,
		});
		const main = fastify();
		const reached: string[] = [];
		main.all("/*", async (request) => {
			reached.push(request.url);
			return "the panel";
		});
		await main.ready();
		const ingress = await createIngressApp({
			hooks: {
				handleHook: async (hookId) => ({
					status: 202,
					body: { result: "queued" },
					hookId,
				}),
			},
			clock: () => T0,
			audit: () => {},
			panel: {
				state: () => ({ aud: audience, verifier, hostname: PANEL }),
				main: { routing: main.routing, server: main.server },
			},
		});
		await ingress.listen({ port: 0, host: "127.0.0.1" });
		try {
			const through = (ingress.server.address() as AddressInfo).port;
			for (const credential of credentials) {
				const headers = {
					...panelHeaders(credential),
					"x-neo-listener": "tunnel",
				};
				for (const url of ["/", "/trpc/auth.me"]) {
					const answer = await ingress.inject({
						method: "GET",
						url,
						headers,
					});
					expect(answer.statusCode, `${credential.name} ${url}`).toBe(401);
				}
				const { status } = await upgrade("/trpc", headers, through);
				expect(status, credential.name).toBe(401);
			}
			expect(reached).toEqual([]);
		} finally {
			await ingress.close();
			await main.close();
		}
	});

	test("no websocket opens for a guest", async () => {
		const sockets = doors.panel.routes.filter(
			(r) => r.websocket && r.method === "GET" && r.url !== "/trpc",
		);
		expect(sockets.length).toBeGreaterThan(2);
		const findings: string[] = [];
		for (const { url } of sockets) {
			findings.push(
				...(await compare(
					url,
					(credential) => opened(filled(url), panelHeaders(credential)),
					credentials,
					OPEN_SOCKETS,
				)),
			);
			const stranger = await opened(filled(url), panelHeaders(null));
			if (stranger.status !== 101) continue;
			// opened only to be told no: closed at once, with a code that says so
			const { code } = JSON.parse(stranger.body) as { code: number | null };
			expect(code, url).not.toBeNull();
			expect(code, url).toBeGreaterThanOrEqual(1008);
		}
		for (const door of Object.keys(MARKS) as Door[])
			if (door !== "panel")
				expect(
					doors[door].routes.filter((r) => r.websocket),
					door,
				).toEqual([]);
		expect(findings).toEqual([]);
	}, 300_000);

	test("the panel gives a guest no code for an app", async () => {
		const asked = await doors.check.app.inject({
			method: "GET",
			url: "/check/address",
			headers: asCaddy(OTHER, "GET", true),
		});
		expect(asked.statusCode).toBe(302);
		const start = new URL(String(asked.headers.location));
		const onSignIn = await doors["sign-in"].app.inject({
			method: "GET",
			url: `/continue${start.search}`,
			headers: signInHeaders(null),
		});
		expect(onSignIn.statusCode).toBe(303);
		const confirm = new URL(String(onSignIn.headers.location));
		expect(confirm.host).toBe(PANEL);
		for (const credential of credentials) {
			const answer = await app.inject({
				method: "GET",
				url: `${confirm.pathname}${confirm.search}`,
				remoteAddress: "127.0.0.1",
				headers: {
					...panelHeaders(credential),
					"sec-fetch-mode": "navigate",
					"sec-fetch-dest": "document",
				},
			});
			expect(answer.statusCode, credential.name).toBe(200);
			expect(answer.body, credential.name).toContain("Sign in to neod first");
			expect(answer.headers.location, credential.name).toBeUndefined();
		}
	});

	test("the walk can tell a sign-in from none", async () => {
		const session = sessionOn(db, "lan", T0);
		const signedIn: Credential = {
			name: "the owner",
			headers: {
				// over https only the `__Host-` cookie counts
				cookie: `__Host-${session.cookie}`,
				"x-neo-csrf": session.csrf,
			},
		};
		let differ = 0;
		for (const procedure of procedures) {
			if (procedure.type !== "query") continue;
			const [mine, stranger] = [
				await callProcedure(procedure, signedIn),
				await callProcedure(procedure, null),
			];
			if (mine.status !== stranger.status) differ += 1;
		}
		expect(differ).toBeGreaterThan(100);
		// and on the routes beside the procedures
		let routes = 0;
		for (const { method, url } of plainRoutes("panel")) {
			if (method !== "GET") continue;
			const status = async (credential: Credential | null) =>
				(
					await app.inject({
						method: "GET",
						url: filled(url),
						remoteAddress: "127.0.0.1",
						headers: panelHeaders(credential),
					})
				).statusCode;
			if ((await status(signedIn)) !== (await status(null))) routes += 1;
		}
		expect(routes).toBeGreaterThan(10);
	}, 600_000);
});
