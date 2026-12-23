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
	CADDY_PLACEHOLDERS,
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

const identitySent = anyCase(IDENTITY.flatMap(allSpellings));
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
	"X-Drop-Sha256",
	"X-Forwarded-For",
	"X-Forwarded-Proto",
	"X-Hub-Signature-256",
	"X-Neon",
];

const everything = [
	...identitySent,
	...anyCase(neoOwn),
	...neoForged,
	...panelNeeds,
	...cloudflareSets,
	...cloudflareForged,
	...benign,
];

type Target = "home" | "home-panel" | "tunnel" | "tunnel-panel";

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
	"home-panel": [...benign, ...neoNamespace],
	tunnel: [...benign, ...cloudflareSets],
	"tunnel-panel": [...benign, ...cloudflareSets, ...neoNamespace],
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

const tunnelUpstream = (host: string, over: Partial<RouteUpstream> = {}) => ({
	host,
	to: { kind: "upstream" as const, upstream: upstream(over) },
	pathPrefix: null,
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
	sleep,
	tunnel: {
		port: 8444,
		ingressPort: 8091,
		hooksHostname: "hooks.example.net",
		panelHostname: PANEL_PUBLIC,
		dropHostname: "drop.example.net",
		dropSocket: "/run/neo-drop/public.sock",
		routes: [
			tunnelUpstream("blog.example.net"),
			tunnelUpstream("nas.example.net", {
				scheme: "https",
				tlsInsecure: true,
			}),
			tunnelUpstream("sleepy.example.net"),
			{
				host: "hooks.example.net",
				to: { kind: "ingress" },
				pathPrefix: "/hooks/",
			},
			{ host: PANEL_PUBLIC, to: { kind: "ingress" }, pathPrefix: null },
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
			const walk = (handlers: Json[], removed: string[]): void => {
				let gone = removed;
				for (const h of handlers) {
					if (h.handler === "headers")
						gone = [...gone, ...(h.request?.delete ?? [])];
					if (h.handler === "reverse_proxy")
						found.push({
							server,
							host,
							path,
							dial: h.upstreams[0].dial,
							removed: gone,
						});
					for (const sub of [
						...(h.routes ?? []),
						...(h.handle_response ?? []).flatMap((r: Json) => r.routes ?? []),
					] as Json[])
						walk(sub.handle ?? [], gone);
				}
			};
			walk(outer.handle ?? [], []);
		}
	}
	return found;
}

function targetOf(proxy: Proxy): Target {
	const tunnel = proxy.server === "tunnel";
	const panel =
		proxy.path === null &&
		proxy.host === (tunnel ? PANEL_PUBLIC : panelHost(names));
	if (tunnel) return panel ? "tunnel-panel" : "tunnel";
	return panel ? "home-panel" : "home";
}

/** The proxies through which a visitor's identity would get somewhere, as readable lines. */
function leaks(config: unknown): string[] {
	return proxiesOf(config).flatMap((proxy) => {
		const left = sorted(caddyDelete(everything, proxy.removed));
		const expected = sorted(survivors[targetOf(proxy)]);
		return JSON.stringify(left) === JSON.stringify(expected)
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

	test("is a headers handler that only deletes from the request", () => {
		for (const handler of [
			stripIdentity(),
			stripIdentity({ toNeod: true }),
			stripIdentity({ tunnel: true }),
			stripIdentity({ tunnel: true, toNeod: true }),
		]) {
			expect(handler.handler).toBe("headers");
			expect(Object.keys(handler)).toEqual(["handler", "request"]);
			expect(Object.keys((handler as Json).request)).toEqual(["delete"]);
		}
	});

	test("by default takes the strictest list: every spelling, neod's namespace and Cloudflare's", () => {
		expect(left(stripIdentity())).toEqual(sorted(survivors.home));
	});

	test("towards neod keeps what neod's own page sends", () => {
		expect(left(stripIdentity({ toNeod: true }))).toEqual(
			sorted(survivors["home-panel"]),
		);
	});

	test("on the tunnel keeps what Cloudflare sets, and only in Cloudflare's spelling", () => {
		expect(left(stripIdentity({ tunnel: true }))).toEqual(
			sorted(survivors.tunnel),
		);
		expect(left(stripIdentity({ tunnel: true, toNeod: true }))).toEqual(
			sorted(survivors["tunnel-panel"]),
		);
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
			expect(leaks(config)).toEqual([]);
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
		expect(leaks(config).length).toBeGreaterThanOrEqual(2);
	});

	test("the removal adds no placeholder", () => {
		expect(() =>
			assertNoPlaceholders(buildCaddyConfig(full), CADDY_PLACEHOLDERS),
		).not.toThrow();
	});
});
