import {
	GatewayNames,
	type GatewayRoute,
	panelHost,
	type RouteUpstream,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { buildCaddyConfig, type CaddyInput } from "./caddy-config.js";
import type { SleepInput, SleepRoute } from "./caddy-sleep.js";
import { IDENTITY_HEADERS, stripIdentity } from "./identity-headers.js";
import {
	assertNoPlaceholders,
	caddyPlaceholders,
	DEFAULT_TOKEN_FILE,
} from "./placeholders.js";

type Json = Record<string, any>;

// ---- what Caddy does with a `delete` list (v2.11.8, modules/caddyhttp/headers/headers.go) --------------------------

/** Go's `textproto.CanonicalMIMEHeaderKey`, which every request header name goes through: `_` is an ordinary letter. */
const canonical = (name: string) =>
	name.toLowerCase().replace(/(^|-)([a-z])/g, (_, a, b) => a + b.toUpperCase());

/** The names left of `headers` after Caddy's `request.delete`. */
function caddyDelete(
	headers: readonly string[],
	list: readonly string[],
): string[] {
	let left = headers.map(canonical);
	for (const entry of list) {
		const name = entry.toLowerCase();
		const matches = (h: string): boolean => {
			const lower = h.toLowerCase();
			if (name.startsWith("*") && name.endsWith("*"))
				return lower.includes(name.slice(1, -1));
			if (name.startsWith("*")) return lower.endsWith(name.slice(1));
			if (name.endsWith("*")) return lower.startsWith(name.slice(0, -1));
			return h === canonical(entry);
		};
		left = left.filter((h) => !matches(h));
	}
	return left;
}

// ---- what a visitor may send ---------------------------------------------------------------------------------------

/** The list of the plan, written out again here so that a name lost in the module fails a test. */
const IDENTITY = [
	"Remote-User",
	"Remote-Email",
	"Remote-Name",
	"Remote-Groups",
	"X-Forwarded-User",
	"X-Forwarded-Email",
	"X-Forwarded-Preferred-Username",
	"X-Forwarded-Groups",
	"X-Webauth-User",
	"X-Neo-Jwt-Assertion",
];

/** Every way to write a name with `-` or `_` between its words. */
function allSpellings(name: string): string[] {
	const [first = "", ...rest] = name.split("-");
	return rest.reduce(
		(done, word) => done.flatMap((s) => [`${s}-${word}`, `${s}_${word}`]),
		[first],
	);
}

const oddCase = (name: string) =>
	[...name].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join("");

const anyCase = (names: string[]) =>
	names.flatMap((n) => [n, n.toLowerCase(), n.toUpperCase(), oddCase(n)]);

/** Names of the families sign-in proxies write, and one more an app may read. */
const OTHERS = [
	"X-Remote-User",
	"X-Remote-Email-Address",
	"X-Auth-Request-User",
	"X-Auth-Request-Preferred-Username",
	// authentik's proxy, as its documentation lists them
	"X-Authentik-Username",
	"X-Authentik-Groups",
	"X-Authentik-Entitlements",
	"X-Authentik-Email",
	"X-Authentik-Name",
	"X-Authentik-Uid",
	"X-Authentik-Jwt",
	"X-Authentik-Meta-Jwks",
	"X-Authentik-Meta-Outpost",
	"X-Authentik-Meta-Provider",
	"X-Authentik-Meta-App",
	"X-Authentik-Meta-Version",
	"X-Webauth-Email",
	"Tailscale-User-Login",
	"X-Authenticated-User",
	// the signed-in person's token (oauth2-proxy `--pass-access-token`) and what `tailscale serve` says they may do
	"X-Forwarded-Access-Token",
	"Tailscale-App-Capabilities",
];
/** Names a proxy or an app's own page uses for something else than saying who somebody is. */
const TECHNICAL = ["X-authentik-CSRF", "X-Authentik-Remote-Ip"];
/** Every other character a header name may hold (RFC 9110, "token"), written out again like the list above. */
const OTHER_CHARACTERS = [..."!#$%&'*+.^`|~"];
/**
 * `name` with one of them between two of its words, at every such place, the other places written with `-` and with a
 * second unusual character. A server that reads each of them like `_` gets one and the same name from all of them.
 * (With `_` in another place the name never gets to a route: Caddy passes on no such name, see the real test.)
 */
function otherSpellingsOf(name: string): string[] {
	const [first = "", ...words] = name.split("-");
	return words.flatMap((_, at) =>
		OTHER_CHARACTERS.flatMap((c) =>
			["-", "~"].map((between) =>
				words.reduce(
					(done, word, i) => done + (i === at ? c : between) + word,
					first,
				),
			),
		),
	);
}
/**
 * Names that read as a name neod removes, written with an unusual character. No proxy, Cloudflare or neod itself writes
 * one, so they go on every route, those to neod and those behind Cloudflare Access too.
 */
const otherwiseWritten = [
	...IDENTITY,
	...OTHERS,
	"X-Original-URL",
	"X-Rewrite-URL",
	"Cf-Access-Authenticated-User-Email",
	"Cf-Access-Jwt-Assertion",
	// the two namespaces, with a name nobody listed
	"Cf-Access-Anything",
	"X-Neo-Anything",
].flatMap(otherSpellingsOf);
/** Names with such a character that no server reads as one of those: they arrive as sent. */
const OTHERWISE_NAMED = [
	"google.rpc.debuginfo-bin",
	"X.Custom",
	"X-Custom.Thing",
	"Grpc.Trace~Bin",
	"My.Remote.User",
	"Remote.Userid",
	// two characters where a name has one: read as `REMOTE__USER`, which is another name
	"Remote..User",
	...OTHER_CHARACTERS.map((c) => `Anything${c}Else`),
];
const identitySent = [
	...anyCase([...IDENTITY, ...OTHERS].flatMap(allSpellings)),
	...otherwiseWritten,
	...anyCase(OTHER_CHARACTERS.map((c) => `Remote${c}User`)),
];
/** Names an app may take the address from: gone before an app, left towards neod, which reads none. */
const addressSent = anyCase(
	["X-Original-URL", "X-Rewrite-URL"].flatMap(allSpellings),
);
/** neod's own namespace: Caddy writes the ones it needs after the removal. */
const neoOwn = ["X-Neo-Listener", "X-Neo-Wake-Client", "X-Neo-Anything"];
/** What neod's web page sends to neod: these must reach the panel. */
const panelNeeds = ["X-Neo-Csrf", "X-Neo-Offset", "X-Neo-Sha256"];
const neoForged = anyCase(
	[...neoOwn, ...panelNeeds]
		.flatMap(allSpellings)
		.filter((n) => n.includes("_")),
);
/** What Cloudflare itself sets on a tunnel request. */
const cloudflareSets = [
	"Cf-Access-Authenticated-User-Email",
	"Cf-Access-Jwt-Assertion",
];
/** Spellings Cloudflare never writes, so only a visitor can have. */
const cloudflareForged = anyCase(
	cloudflareSets.flatMap(allSpellings).filter((n) => n.includes("_")),
);
const benign = [
	"Accept",
	"Authorization",
	"Cf-Connecting-Ip",
	"Cookie",
	"Remote-Addr",
	"User-Agent",
	...TECHNICAL,
	"X-Drop-Sha256",
	"X-Forwarded-For",
	"X-Forwarded-Proto",
	"X-Hub-Signature-256",
	"X-Neon",
	...OTHERWISE_NAMED,
];

const everything = [
	...identitySent,
	...addressSent,
	...anyCase(neoOwn),
	...neoForged,
	...panelNeeds,
	...cloudflareSets,
	...cloudflareForged,
	...benign,
];

// ---- the cookie of Cloudflare Access -------------------------------------------------------------------------------

/** What Caddy does with a `replace` list on a header value (Go's `ReplaceAllString`, one rule after the other). */
const caddyReplace = (
	value: string,
	rules: ReadonlyArray<{ search_regexp: string; replace: string }>,
) =>
	rules.reduce(
		(v, r) => v.replace(new RegExp(r.search_regexp, "g"), r.replace),
		value,
	);

/** The token cookie, also as PHP reads it (`.`, ` ` and `[` in a name become `_`). */
const CF_COOKIES = [
	"CF_Authorization=a",
	"CF_Authorization=b",
	"CF.Authorization=c",
	"CF Authorization=d",
	"CF[Authorization=e",
	"CF_Authorization = f",
];
const OTHER_COOKIES = [
	"keep=1",
	"XCF_Authorization=2",
	"CF_AuthorizationX=3",
	"note=CF_Authorization=4",
];
const COOKIE_SENT = [
	...CF_COOKIES.slice(0, 1),
	...OTHER_COOKIES.slice(0, 1),
	...CF_COOKIES.slice(1),
	...OTHER_COOKIES.slice(1),
].join("; ");
/** The pairs a server would read from a `Cookie` value. */
const pairs = (cookie: string) =>
	cookie
		.split(";")
		.map((p) => p.trim())
		.filter((p) => p !== "");

type Target =
	| "home"
	| "home-panel"
	| "tunnel"
	| "tunnel-panel"
	| "tunnel-access"
	| "tunnel-panel-access"
	| "tunnel-check";

/** Everything that starts `X-Neo-`, the only part of the namespace neod can ever read. */
const neoNamespace = [
	...panelNeeds,
	...neoOwn,
	...neoForged.filter((n) => n.toLowerCase().startsWith("x-neo-")),
];

/**
 * What must be left of everything a visitor sent, per kind of route. Towards neod the whole `X-Neo-` namespace stays (its
 * own page uses it, and neod reads no name it does not know); no app gets any of it.
 */
const survivors: Record<Target, string[]> = {
	home: benign,
	"home-panel": [...benign, ...addressSent, ...neoNamespace],
	// a public name without a Cloudflare Access policy: nothing sets those headers there, so only a visitor can
	tunnel: benign,
	"tunnel-panel": [...benign, ...addressSent, ...neoNamespace],
	"tunnel-access": [...benign, ...cloudflareSets],
	// neod's check of a public address: of what a visitor can send, Cloudflare's signed pass alone, which neod verifies
	"tunnel-check": [...benign, "Cf-Access-Jwt-Assertion"],
	"tunnel-panel-access": [
		...benign,
		...addressSent,
		...cloudflareSets,
		...neoNamespace,
	],
};

const sorted = (names: readonly string[]) =>
	[...new Set(names.map(canonical))].sort();

// ---- the finished configuration ------------------------------------------------------------------------------------

const names = GatewayNames.parse({ base: "example.net", sub: "lab" });
const PANEL_PUBLIC = "neo.example.net";

const upstream = (over: Partial<RouteUpstream> = {}): RouteUpstream => ({
	host: "192.168.1.50",
	port: 3000,
	scheme: "http",
	tlsInsecure: false,
	...over,
});

let nextId = 0;
const route = (
	label: string,
	over: Partial<GatewayRoute> = {},
): GatewayRoute => ({
	id: `r${nextId++}`.padEnd(12, "0"),
	label,
	listener: "internal",
	owner: { kind: "stack", id: label },
	upstream: upstream(),
	access: { kind: "any" },
	auth: "none",
	createdAt: 1,
	updatedAt: 1,
	...over,
});

const machine = {
	kind: "machine",
	uuid: "11111111-2222-4333-8444-555555555555",
} as const;
const ownApp = { kind: "app", id: "abcdefabcdef" } as const;
const vscode = { kind: "vscode", id: "vm-dev" } as const;
const socket = {
	kind: "unix",
	path: "/run/neo-vscode/dev.sock",
	scheme: "http",
} as const;

const routes: GatewayRoute[] = [
	route("open"),
	route("locked", { auth: "neo" }),
	route("lanonly", { access: { kind: "lan" } }),
	route("tailonly", { access: { kind: "tailnet" }, auth: "neo" }),
	route("device", {
		owner: machine,
		upstream: upstream({ scheme: "https", serverName: "device.example.com" }),
	}),
	route("devicelocked", { owner: { ...machine, slot: "b" }, auth: "neo" }),
	route("own", { owner: ownApp }),
	route("ownlocked", { owner: { ...ownApp, id: "fedcbafedcba" }, auth: "neo" }),
	route("code", { owner: vscode, upstream: socket, auth: "neo" }),
	// the builder never serves a VS Code route openly, whatever is stored
	route("codenone", { owner: { ...vscode, id: "vm-two" }, upstream: socket }),
	route("sleepy"),
	route("sleepylocked", { auth: "neo" }),
	route("signedin", { auth: "login" }),
];

const byLabel = (label: string) =>
	routes.find((r) => r.label === label) as GatewayRoute;

const sleepRoute = (slot: string): SleepRoute => ({
	slot,
	tier: "internal",
	ignore: ["/health"],
});

const sleep: SleepInput = {
	wakerSocket: "/var/lib/neo-gateway/caddy/stack-wake.sock",
	logPort: 8097,
	heartbeatSocket: "/run/neo-caddy/heartbeat.sock",
	markerDir: "/var/lib/neo-gateway/caddy/sleep",
	routes: new Map([
		[`private:${byLabel("sleepy").id}`, sleepRoute("private:a")],
		[`private:${byLabel("sleepylocked").id}`, sleepRoute("private:b")],
		[
			"public:sleepy.example.net",
			{ ...sleepRoute("public:c"), tier: "public" },
		],
	]),
};

const tunnelUpstream = (
	host: string,
	over: Partial<RouteUpstream> = {},
	cloudflareAccess = false,
) => ({
	host,
	to: { kind: "upstream" as const, upstream: upstream(over) },
	pathPrefix: null,
	...(cloudflareAccess ? { cloudflareAccess } : {}),
});

const full: CaddyInput = {
	names,
	listen: { lan: "192.168.1.20", tailscale: "100.64.0.7" },
	lanCidr: "192.168.1.0/24",
	panelPort: 8080,
	routes,
	issuer: "acme",
	acmeCa: "production",
	tokenFile: DEFAULT_TOKEN_FILE,
	adminSocket: "unix//run/neo-caddy/admin.sock|0660",
	storageRoot: "/var/lib/neo-caddy/data",
	unlockCertificate: true,
	appLogin: { socket: "/run/neo/app-login.sock" },
	sleep,
	tunnel: {
		port: 8444,
		ingressPort: 8091,
		hooksHostname: "hooks.example.net",
		panelHostname: PANEL_PUBLIC,
		dropHostname: "drop.example.net",
		dropSocket: "/run/neo-drop/public.sock",
		routes: [
			tunnelUpstream("blog.example.net", {}, true),
			tunnelUpstream("nas.example.net", {
				scheme: "https",
				tlsInsecure: true,
			}),
			tunnelUpstream("sleepy.example.net"),
			{
				...tunnelUpstream("music.example.net", {}, true),
				check: { tellApp: true },
			},
			{
				host: "hooks.example.net",
				to: { kind: "ingress" },
				pathPrefix: "/hooks/",
			},
			{
				host: PANEL_PUBLIC,
				to: { kind: "ingress" },
				pathPrefix: null,
				cloudflareAccess: true,
			},
			{ host: "drop.example.net", to: { kind: "drop" }, pathPrefix: null },
		],
	},
};

const inputs: Array<[string, CaddyInput]> = [
	["everything at once", full],
	[
		"without sleep and tunnel",
		{ ...full, sleep: undefined, tunnel: undefined },
	],
	["only the panel", { ...full, routes: [], sleep: undefined }],
	[
		"public names without any Cloudflare Access policy",
		{
			...full,
			tunnel: {
				...(full.tunnel as NonNullable<CaddyInput["tunnel"]>),
				routes: (full.tunnel as NonNullable<CaddyInput["tunnel"]>).routes.map(
					({ cloudflareAccess, ...r }) => r,
				),
			},
		},
	],
	[
		"one address only, internal issuer, no LAN network known",
		{
			...full,
			listen: { lan: null, tailscale: "100.64.0.7" },
			lanCidr: null,
			issuer: "internal",
		},
	],
];

interface Proxy {
	server: string;
	/** The host and path of the outer route. */
	host: string;
	path: string | null;
	dial: string;
	/** Every name deleted from the request before this handler runs. */
	removed: string[];
	/** Every rewrite of the `Cookie` header before this handler runs. */
	cookie: Array<{ search_regexp: string; replace: string }>;
}

/** Every `reverse_proxy` object anywhere, however it got there. */
function countProxies(node: unknown): number {
	if (Array.isArray(node))
		return node.reduce<number>((n, item) => n + countProxies(item), 0);
	if (typeof node !== "object" || node === null) return 0;
	const own = (node as Json).handler === "reverse_proxy" ? 1 : 0;
	return Object.values(node).reduce<number>(
		(n, item) => n + countProxies(item),
		own,
	);
}

/**
 * Walks the handler lists of every route the way Caddy runs them: in order, into subroutes and `handle_response`. A
 * removal counts only for what comes after it in the same list or below it, never for a sibling route.
 */
function proxiesOf(config: unknown): Proxy[] {
	const found: Proxy[] = [];
	const servers = ((config as Json).apps.http?.servers ?? {}) as Json;
	for (const [server, value] of Object.entries<Json>(servers)) {
		for (const outer of [
			...(value.routes ?? []),
			...(value.errors?.routes ?? []),
		] as Json[]) {
			const host = outer.match?.[0]?.host?.[0] ?? "";
			const path = outer.match?.[0]?.path?.[0] ?? null;
			const walk = (
				handlers: Json[],
				removed: string[],
				rewritten: Proxy["cookie"],
			): void => {
				let gone = removed;
				let cookie = rewritten;
				for (const h of handlers) {
					if (h.handler === "headers") {
						gone = [...gone, ...(h.request?.delete ?? [])];
						cookie = [...cookie, ...(h.request?.replace?.Cookie ?? [])];
					}
					if (h.handler === "reverse_proxy")
						found.push({
							server,
							host,
							path,
							dial: h.upstreams[0].dial,
							removed: gone,
							cookie,
						});
					for (const sub of [
						...(h.routes ?? []),
						...(h.handle_response ?? []).flatMap((r: Json) => r.routes ?? []),
					] as Json[])
						walk(sub.handle ?? [], gone, cookie);
					// what an answer that lets the request go on takes off it stays off for the handlers after the subrequest
					// (a route of it with a matcher is a copy from the answer)
					for (const route of (h.handle_response ?? []).flatMap(
						(r: Json) => r.routes ?? [],
					) as Json[]) {
						if (route.match) continue;
						for (const step of route.handle ?? []) {
							gone = [...gone, ...(step.request?.delete ?? [])];
							cookie = [...cookie, ...(step.request?.replace?.Cookie ?? [])];
						}
					}
				}
			};
			walk(outer.handle ?? [], [], []);
		}
	}
	return found;
}

/** The public names of an input that a Cloudflare Access policy protects. */
const protectedNames = (input: CaddyInput) =>
	new Set(
		(input.tunnel?.routes ?? [])
			.filter((r) => r.cloudflareAccess === true)
			.map((r) => r.host),
	);

function targetOf(proxy: Proxy, access: Set<string>): Target {
	const tunnel = proxy.server === "tunnel";
	if (tunnel && proxy.host === "music.example.net")
		return proxy.dial.startsWith("unix/") ? "tunnel-check" : "tunnel";
	const panel =
		proxy.path === null &&
		proxy.host === (tunnel ? PANEL_PUBLIC : panelHost(names));
	if (!tunnel) return panel ? "home-panel" : "home";
	if (access.has(proxy.host))
		return panel ? "tunnel-panel-access" : "tunnel-access";
	return panel ? "tunnel-panel" : "tunnel";
}

/** What is left of everything sent after a list of removals. Few lists differ, and each takes a while to apply. */
const leftAfter = new Map<string, string[]>();
function leftOfEverything(removed: readonly string[]): string[] {
	const key = removed.join("\n");
	const known = leftAfter.get(key);
	if (known) return known;
	const left = sorted(caddyDelete(everything, removed));
	leftAfter.set(key, left);
	return left;
}

/** The proxies through which a visitor's identity would get somewhere, as readable lines. */
function leaks(config: unknown, access: Set<string>): string[] {
	return proxiesOf(config).flatMap((proxy) => {
		const target = targetOf(proxy, access);
		const left = leftOfEverything(proxy.removed);
		const expected = sorted(survivors[target]);
		const cookie = pairs(caddyReplace(COOKIE_SENT, proxy.cookie));
		const cookieExpected = /access|check/.test(target)
			? pairs(COOKIE_SENT)
			: OTHER_COOKIES;
		return JSON.stringify(left) === JSON.stringify(expected) &&
			JSON.stringify(cookie) === JSON.stringify(cookieExpected)
			? []
			: [`${proxy.server} ${proxy.host}${proxy.path ?? ""} -> ${proxy.dial}`];
	});
}

// --------------------------------------------------------------------------------------------------------------------

describe("IDENTITY_HEADERS", () => {
	test("is the list of the plan", () => {
		expect([...IDENTITY_HEADERS]).toEqual(IDENTITY);
	});
});

describe("stripIdentity", () => {
	const left = (handler: Json) =>
		sorted(caddyDelete(everything, handler.request.delete));
	const cookie = (handler: Json, sent: string) =>
		caddyReplace(sent, handler.request.replace?.Cookie ?? []);

	test("is a headers handler that only takes away from the request", () => {
		for (const handler of [
			stripIdentity(),
			stripIdentity({ toNeod: true }),
			stripIdentity({ cloudflareAccess: true }),
			stripIdentity({ cloudflareAccess: true, toNeod: true }),
		]) {
			expect(handler.handler).toBe("headers");
			expect(Object.keys(handler)).toEqual(["handler", "request"]);
			for (const key of Object.keys((handler as Json).request))
				expect(["delete", "replace"]).toContain(key);
		}
	});

	test.each([
		{},
		{ toNeod: true },
		{ cloudflareAccess: true },
		{ cloudflareAccess: true, toNeod: true },
	])(
		"takes a name away whatever stands between its words, and no other name: %o",
		(options) => {
			const gone = [
				"Remote.User",
				"Remote~User",
				"rEMOTE.uSER",
				"REMOTE~EMAIL",
				"X.Forwarded.User",
				"x~forwarded-user",
				"X-Neo.Jwt~Assertion",
				"Cf.Access.Jwt.Assertion",
			];
			const arrive = ["google.rpc.debuginfo-bin", "X.Custom"];
			const handler = stripIdentity(options) as Json;
			expect(caddyDelete([...gone, ...arrive], handler.request.delete)).toEqual(
				arrive.map(canonical),
			);
		},
	);

	test("by default takes the strictest list: every spelling, neod's namespace and Cloudflare's", () => {
		expect(left(stripIdentity())).toEqual(sorted(survivors.home));
	});

	test("towards neod keeps what neod's own page sends", () => {
		expect(left(stripIdentity({ toNeod: true }))).toEqual(
			sorted(survivors["home-panel"]),
		);
	});

	// authentik published behind the gateway: without its own page's CSRF header nothing can be saved there
	test.each([
		{},
		{ toNeod: true },
		{ cloudflareAccess: true },
		{ cloudflareAccess: true, toNeod: true },
	])("leaves a proxy's own technical headers: %o", (options) => {
		const handler = stripIdentity(options) as Json;
		expect(
			sorted(caddyDelete(anyCase(TECHNICAL), handler.request.delete)),
		).toEqual(sorted(TECHNICAL));
	});

	test("behind Cloudflare Access keeps what Cloudflare sets, and only in Cloudflare's spelling", () => {
		expect(left(stripIdentity({ cloudflareAccess: true }))).toEqual(
			sorted(survivors["tunnel-access"]),
		);
		expect(
			left(stripIdentity({ cloudflareAccess: true, toNeod: true })),
		).toEqual(sorted(survivors["tunnel-panel-access"]));
		expect(cookie(stripIdentity({ cloudflareAccess: true }), COOKIE_SENT)).toBe(
			COOKIE_SENT,
		);
	});

	test("without Cloudflare Access takes its cookie out, every one, and leaves the other cookies", () => {
		const handler = stripIdentity();
		expect(pairs(cookie(handler, COOKIE_SENT))).toEqual(OTHER_COOKIES);
		expect(cookie(handler, "CF_Authorization=a; CF_Authorization=b")).toBe("");
		expect(cookie(handler, "CF_Authorization=a; y=2")).toBe("y=2");
		expect(cookie(handler, "x=1;CF_Authorization=a;y=2")).toBe("x=1;y=2");
		expect(cookie(handler, "CF_Authorization=a")).toBe("");
		expect(cookie(handler, "x=1; y=2")).toBe("x=1; y=2");
	});
});

describe("the finished configuration", () => {
	test.each(inputs)(
		"%s: every reverse_proxy comes after the removal",
		(_, input) => {
			const config = buildCaddyConfig(input);
			const proxies = proxiesOf(config);
			expect(proxies.length).toBeGreaterThan(0);
			// a proxy in a place the walk does not reach would not be checked
			expect(proxies.length).toBe(countProxies(config));
			expect(leaks(config, protectedNames(input))).toEqual([]);
		},
	);

	test("the full input reaches every kind of route", () => {
		const reached = new Set(
			proxiesOf(buildCaddyConfig(full)).map((p) => `${p.server} ${p.dial}`),
		);
		for (const kind of [
			"internal 127.0.0.1:8080",
			"internal 192.168.1.50:3000",
			"internal unix//run/neo-vscode/dev.sock",
			"internal unix//run/neo/svc-auth.sock",
			"internal unix//run/neo/app-login.sock",
			"internal unix//var/lib/neo-gateway/caddy/stack-wake.sock",
			"tunnel 127.0.0.1:8091",
			"tunnel 192.168.1.50:3000",
			"tunnel unix//run/neo-drop/public.sock",
			"tunnel unix//var/lib/neo-gateway/caddy/stack-wake.sock",
		])
			expect(reached).toContain(kind);
	});

	test("a route without the removal is found", () => {
		const config = buildCaddyConfig(full) as Json;
		const all = config.apps.http.servers;
		for (const server of ["internal", "tunnel"]) {
			const victim = (all[server].routes as Json[]).find(
				(r) => r.handle?.[0]?.request?.delete,
			) as Json;
			victim.handle.shift();
		}
		expect(leaks(config, protectedNames(full)).length).toBeGreaterThanOrEqual(
			2,
		);
	});

	test("a public name that keeps Cloudflare's headers without being known as protected is found", () => {
		expect(leaks(buildCaddyConfig(full), new Set()).length).toBe(2);
	});

	test("the removal adds no placeholder", () => {
		expect(() =>
			assertNoPlaceholders(
				buildCaddyConfig(full),
				caddyPlaceholders(
					DEFAULT_TOKEN_FILE,
					undefined,
					"/run/neo/app-login.sock",
				),
			),
		).not.toThrow();
	});
});
