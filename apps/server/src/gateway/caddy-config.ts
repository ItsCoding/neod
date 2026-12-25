import {
	type GatewayNames,
	type GatewayRoute,
	internalHost,
	isUnixUpstream,
	LOGIN_LABEL,
	NeoError,
	panelHost,
	panelOrigin,
	type RouteAccess,
	type RouteUpstream,
	zoneOf,
} from "@neo/shared";
import {
	COPIED_HEADERS,
	PUBLIC_COPIED_HEADERS,
} from "../app-login/identity.js";
import { downPage } from "../app-login/pages.js";
import {
	IGNORE_PATH,
	type SleepInput,
	sleepHandlers,
	sleepHeartbeatServer,
	sleepLogging,
	sleepServerLogs,
} from "./caddy-sleep.js";
import { stripIdentity } from "./identity-headers.js";
import { LEADS_TO_HEADER, leadsTo, publicLeadsTo } from "./leads-to.js";
import { otherNeodProblem } from "./other-neod.js";
import {
	AUTH_DOWN,
	authDownExpression,
	type ClientKind,
	NOT_FOUND,
	type PageDef,
	pageRoutes,
	refusal,
	SIGN_IN_DOWN,
	TUNNEL_NOT_FOUND,
	TUNNEL_UPSTREAM_DOWN,
	UPSTREAM_DOWN,
	UPSTREAM_DOWN_EXPRESSION,
} from "./pages.js";

// The one builder of Caddy's configuration (S1): JSON built from objects, never the Caddyfile adapter and never a string
// template. Golden files in __golden__/ pin its output. Every string that comes from the owner passed a schema of
// @neo/shared that refuses braces; assertNoPlaceholders (placeholders.ts) checks the result again before every load.

/**
 * A public name the Cloudflare Tunnel serves (3.8): one label under the owner's base domain, never below the internal
 * zone. `upstream` goes to a stack on neo-proxy, `ingress` to neo's own tunnel listener (the hooks and the panel), `drop` to
 * neo Drop's public service (its links), which is its own process behind its own unix socket and never the panel's listener,
 * and `signin` to the public sign-in for apps, a process of its own in the same way.
 */
export interface TunnelRoute {
	host: string;
	to:
		| { kind: "upstream"; upstream: RouteUpstream }
		| { kind: "ingress" }
		| { kind: "drop" }
		| { kind: "signin" };
	/** `/hooks/` limits the route to the webhook paths (the hooks hostname). */
	pathPrefix: "/hooks/" | null;
	/** neod's data says a Cloudflare Access policy protects this name; without it what Cloudflare would set is removed. */
	cloudflareAccess?: boolean;
	/**
	 * A stack's or a machine's name behind Cloudflare Access. With sign-in to apps neod is asked before every request
	 * (`app-login/public-gate.ts`); without it a name that tells the app who signed in (`tellApp`) is closed.
	 */
	check?: { tellApp: boolean };
}

/**
 * The tunnel server (D16): `127.0.0.1:<port>` only, reached through cloudflared. `ingressPort` is neo's own tunnel
 * listener (`NEO_TUNNEL_INGRESS_PORT`); an `ingress` route may only name `hooksHostname` or `panelHostname`.
 */
export interface CaddyTunnelInput {
	port: number;
	ingressPort: number;
	hooksHostname: string | null;
	panelHostname: string | null;
	routes: TunnelRoute[];
	/** neo Drop's public hostname and the unix socket of its public service (an absolute path ending in .sock); both set when there is a `drop` route. */
	dropHostname?: string | null;
	dropSocket?: string;
	/** As `dropHostname` and `dropSocket`, for the public sign-in (`neo-signin-public`). */
	signinHostname?: string | null;
	signinSocket?: string;
}

export const TUNNEL_DEFAULT_PORT = 8444;
/**
 * neo's service-auth listener (Desktop view), asked by Caddy for every request of an `auth: "neo"` route. It listens on a
 * Unix socket in a directory only neo can write (`RuntimeDirectory=neo`), not on a TCP port: whoever can bind the socket
 * path is the authority for every desktop-only app, and on a loopback port that would be any local process.
 */
export const SVC_AUTH_DEFAULT_SOCKET = "/run/neo/svc-auth.sock";
/** The `X-Neo-Listener` value Caddy writes on a request to the service-auth listener. */
export const SVC_AUTH_LISTENER = "svc-auth";

/**
 * Where Caddy asks about a request. Only here does neod read `X-Neo-Uri`: each route with this path removes what a
 * visitor sent under `X-Neo-*` and writes it itself. A check on plain `/check` comes with no address.
 */
export const CHECK_PATH = "/check/address";
/** The check of a public address behind Cloudflare Access, on the same socket (`app-login/public-gate.ts`). */
export const PUBLIC_CHECK_PATH = "/check/public";

/** The grant cookie of a desktop-only app (a `__Host-` cookie: Secure, host-only, Path=/). */
export const SVC_COOKIE = "__Host-neo_svc";
/** The path prefix on a desktop-only host that belongs to neo's listener and never reaches the app. */
export const SVC_WELL_KNOWN = "/.well-known/neo-desktop/";
/**
 * What the private listener takes of request headers, with sign-in to apps: neod takes up to 64 KiB (`header-limit.ts`)
 * and answers what is larger itself, so Caddy has to hand it on. The tunnel's server keeps Caddy's own limit.
 */
const CADDY_MAX_HEADER_BYTES = 1024 * 1024;

/** The paths of a `login` app's own host that neod answers: the end of a sign-in and signing out. */
export const LOGIN_WELL_KNOWN = "/.well-known/neo-login/";

export interface CaddyInput {
	names: GatewayNames;
	/** The addresses the internal server listens on; a missing one leaves only the other. */
	listen: { lan: string | null; tailscale: string | null };
	/** The LAN's network (`192.168.1.0/24`), for the `lan` route access; the private ranges when unknown. */
	lanCidr?: string | null;
	panelPort: number;
	routes: GatewayRoute[];
	/**
	 * The id the passes of an address are made for; null: it has none. Given while sign-in to apps is on: every route
	 * that asks neod then says what it was built for (`leads-to.ts`).
	 */
	audienceOf?: (route: GatewayRoute) => string | null;
	/** The same for a checked public name of the tunnel: the id its route is built for. */
	publicIdOf?: (host: string) => string;
	issuer: "acme" | "internal";
	acmeCa: "production" | "staging";
	/** The file the DNS token is read from (`{file.<path>}`); only the path is in the configuration. */
	tokenFile: string;
	adminSocket: string;
	storageRoot: string;
	tunnel?: CaddyTunnelInput;
	/**
	 * The Unix socket of neo's service-auth listener, which every `auth: "neo"` route asks. Default
	 * `SVC_AUTH_DEFAULT_SOCKET`.
	 */
	svcAuthSocket?: string;
	/** The socket of the sign-in host `login.<zone>`; without it the zone has none (feature `app-login` off). */
	appLogin?: { socket: string };
	/**
	 * The https origins that may frame an internal app (`frame-ancestors`): the panel, and a published panel name of
	 * the same site. Default: the panel's own origin.
	 */
	panelOrigins?: string[];
	/**
	 * With the state lock: Caddy also gets a certificate for the panel's own name (an exact name, not the wildcard), which the lock
	 * page serves before the encrypted volume is open (a helper copies it to /etc/neo/unlock-tls). Absent or false: the
	 * configuration is exactly what it was before the state lock existed.
	 */
	unlockCertificate?: boolean;
	/**
	 * Stacks with Sleep when idle (`caddy-sleep.ts`). Absent, or without routes: the configuration is exactly what it
	 * is without the feature.
	 */
	sleep?: SleepInput;
	/**
	 * The routes the owner marked by command as another neod, by route id: the name that neod answers to
	 * (`other-neod.ts`). Absent, empty, or a mark that does not hold: the configuration is exactly what it is without.
	 */
	otherNeods?: ReadonlyMap<string, string>;
}

export type CaddyConfig = Record<string, unknown>;

const ACME_CA = {
	production: "https://acme-v02.api.letsencrypt.org/directory",
	staging: "https://acme-staging-v02.api.letsencrypt.org/directory",
} as const;

/** What a terminal or console socket survives of a configuration reload; clients reconnect afterwards anyway. */
export const STREAM_CLOSE_DELAY = "5m";

/** 100.64.0.0/10: Tailscale's IPv4 range. */
export const TAILNET_CIDR = "100.64.0.0/10";
const PRIVATE_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];

const FILE_PATH = /^\/[A-Za-z0-9._/-]{1,200}$/;
const IPV4 = /^(\d{1,3})(\.\d{1,3}){3}$/;

function mustBe(ok: boolean, what: string): void {
	if (!ok)
		throw new NeoError(
			"INTERNAL",
			`The gateway configuration was not built: ${what}`,
		);
}

/** Caddy's `dial`: `host:port`, or `unix/<absolute path>` (so `unix//run/x.sock`) for the VS Code route's socket. */
function dial(u: RouteUpstream): string {
	if (!isUnixUpstream(u)) return `${u.host}:${u.port}`;
	mustBe(FILE_PATH.test(u.path), "the socket of an upstream is not a path");
	return `unix/${u.path}`;
}

/**
 * One `replace` rule of Caddy's header ops (Go RE2). Every rule is applied to every line of the header, in order.
 */
interface HeaderReplacement {
	search_regexp: string;
	replace: string;
}

/**
 * Removes the `frame-ancestors` directive from a Content-Security-Policy value, and nothing else. A value is one policy
 * (`;` between directives) or several (`,` between policies); the directive can stand first, in the middle or last, with
 * or without a source list, in any case. The match takes the delimiter in front of the directive (or the start of the
 * value) and the one behind it, and puts back the one behind it (`$2`), so `a; frame-ancestors x; b` becomes `a; b`,
 * `a; frame-ancestors x` becomes `a`, and `a, frame-ancestors x; b` keeps a boundary. The name must be followed by
 * white space, a delimiter or the end, so a longer name that only starts with it (`frame-ancestors-x`) stays. No braces:
 * Caddy reads `{...}` in a regexp as a placeholder, and the placeholder guard (placeholders.ts) refuses any other.
 */
const FRAME_ANCESTORS = String.raw`(?i)(^|[;,])\s*frame-ancestors(?:\s[^;,]*)?([;,]|$)`;
/**
 * A match takes the delimiter behind the directive, so two directives in a row (`frame-ancestors a; frame-ancestors b`)
 * need a second pass for the second one; a browser enforces the first of a repeated directive, and removing only that
 * would turn the second into the enforced one. Three passes remove up to four of them in one line, more than any real
 * app sends; what would still remain only makes the app unframable, never frameable by a site that is not the panel.
 */
const FRAME_ANCESTORS_PASSES = 3;
/** A directive that stood first leaves a delimiter at the start of the value. */
const LEADING_DELIMITER = String.raw`^\s*[;,]\s*`;

/** The rules that turn a Content-Security-Policy value into the same value without its `frame-ancestors`. */
export const FRAME_ANCESTORS_STRIP: readonly HeaderReplacement[] = [
	...Array.from({ length: FRAME_ANCESTORS_PASSES }, () => ({
		search_regexp: FRAME_ANCESTORS,
		replace: "$2",
	})),
	{ search_regexp: LEADING_DELIMITER, replace: "" },
];

/** The two headers whose `frame-ancestors` the gateway removes (the report-only one is stripped too: it only reports). */
export const CSP_HEADERS = [
	"Content-Security-Policy",
	"Content-Security-Policy-Report-Only",
] as const;

/** `remote_ip` ranges of a route's access, or null for "anyone who reaches the listener". */
export function accessRanges(
	access: RouteAccess,
	lanCidr: string | null | undefined,
): string[] | null {
	switch (access.kind) {
		case "any":
			return null;
		case "lan":
			return lanCidr ? [lanCidr] : PRIVATE_RANGES;
		case "tailnet":
			return [TAILNET_CIDR];
		case "cidrs":
			return [...access.cidrs];
	}
}

/**
 * The `transport` of a reverse_proxy to this upstream: none for http, TLS settings for https. Shared by the internal routes
 * and the tunnel server, so a public name reaches an https device the way its internal name does.
 */
function upstreamTransport(
	upstream: RouteUpstream,
): Record<string, unknown> | undefined {
	if (upstream.scheme !== "https") return undefined;
	// Caddy dials the pinned IPv4 but must verify the certificate for the name the owner typed: without `server_name`
	// it would verify against the IP, which a certificate for a host name never covers (a 502 for a healthy device).
	const serverName = upstream.tlsInsecure ? undefined : upstream.serverName;
	if (serverName !== undefined)
		mustBe(
			/^[a-z0-9.-]{1,253}$/.test(serverName) && !IPV4.test(serverName),
			"the server name of an upstream is not a host name",
		);
	return {
		protocol: "http",
		tls: upstream.tlsInsecure
			? { insecure_skip_verify: true }
			: serverName !== undefined
				? { server_name: serverName }
				: {},
	};
}

// neod's cookies on an app's host, and those of the panel should a browser ever send them there. Each pair is taken out
// wherever it stands in the line, also a second one of the same name.
const HOST_COOKIE_NAMES = [
	"svc",
	"session",
	"device",
	"round",
	"way",
	"guest",
	"(login|hop)_[A-Za-z0-9_-]*",
];
const cookiesNamed = (names: string[]) =>
	`__Host-neo_(${names.join("|")})|neo_session|neo_device`;
const NEOD_COOKIES = cookiesNamed(HOST_COOKIE_NAMES);
// What a marked address still loses: everything but the panel's session and device cookie, which under this address are
// the other neod's own. A name added above is in both.
const NEOD_APP_COOKIES = cookiesNamed(
	HOST_COOKIE_NAMES.filter((name) => name !== "session" && name !== "device"),
);
const cookieStrip = (names: string): HeaderReplacement[] => [
	{
		search_regexp: `(^|;)\\s*(${names})\\s*=[^;]*`,
		replace: "",
	},
	// the separator left in front when the first pair went
	{ search_regexp: "^\\s*;\\s*", replace: "" },
];
const NEOD_COOKIE_STRIP = cookieStrip(NEOD_COOKIES);
const NEOD_APP_COOKIE_STRIP = cookieStrip(NEOD_APP_COOKIES);

/**
 * A reverse_proxy to one upstream. Caddy sets `X-Neo-Listener` itself and replaces whatever the client sent
 * (`set` overwrites), and `X-Forwarded-For` is the one client address Caddy saw, written as the placeholder
 * `{http.vars.client_ip}`. `X-Forwarded-Proto` and `X-Forwarded-Host` are Caddy's own for an untrusted client.
 */
function reverseProxy(
	upstream: RouteUpstream,
	/** The upstream is an app, not neod: none of neod's cookies reaches it, and neod says who may frame it. */
	app = false,
	/** A marked address: the name the other neod behind it answers to, sent as `Host` and checked in its certificate. */
	neod?: string,
): Record<string, unknown> {
	const requestHeaders: Record<string, unknown> = {
		set: {
			"X-Neo-Listener": ["internal"],
			"X-Forwarded-For": ["{http.vars.client_ip}"],
			...(neod === undefined ? {} : { Host: [neod] }),
		},
	};
	const headers: Record<string, unknown> = { request: requestHeaders };
	// Stripped from every `Cookie` line (spike 4.4), also on an open address: its app may have had grants before.
	if (app)
		requestHeaders.replace = {
			Cookie: neod === undefined ? NEOD_COOKIE_STRIP : NEOD_APP_COOKIE_STRIP,
		};
	if (app) {
		// The app's own framing policy goes (an internal app is framed by the panel, FA): `X-Frame-Options` is removed and
		// `frame-ancestors` is cut out of its Content-Security-Policy lines, every other directive stays. neo's own
		// `frame-ancestors` is added by `frameAncestorsHeader`, a handler in front of this one: Caddy applies `add` before
		// `replace` inside one set of header operations, so an `add` here would be cut out again.
		headers.response = {
			delete: ["X-Frame-Options"],
			replace: Object.fromEntries(
				CSP_HEADERS.map((name) => [name, FRAME_ANCESTORS_STRIP]),
			),
		};
	}
	const handler: Record<string, unknown> = {
		handler: "reverse_proxy",
		upstreams: [{ dial: dial(upstream) }],
		headers,
		stream_close_delay: STREAM_CLOSE_DELAY,
	};
	const transport = upstreamTransport(
		neod === undefined || isUnixUpstream(upstream)
			? upstream
			: { ...upstream, serverName: neod },
	);
	if (transport) handler.transport = transport;
	return handler;
}

/**
 * Browsers keep to https for this host from then on. This host only, and only with sign-in to apps: without the feature
 * no name is held to https. One day for a start: a browser that saw it keeps to https that long, also after the feature is
 * switched off, and nothing neod sends then takes it back (docs/app-login.md).
 */
const HSTS = {
	handler: "headers",
	response: {
		deferred: true,
		set: { "Strict-Transport-Security": ["max-age=86400"] },
	},
};

/** The `@id` of the panel's route: the uninstaller deletes it by this id from the Caddy that keeps running. */
export const PANEL_ROUTE_ID = "neo-panel";

/**
 * neo's `frame-ancestors 'self' <panel origins>`, written when the response headers go out (`deferred`), after the reverse
 * proxy has copied the app's headers (already without its own `frame-ancestors`). Only the app itself (`'self'`: apps
 * that frame their own pages, such as Home Assistant add-on panels, Proxmox consoles or Grafana embeds, keep working)
 * and the panel can frame the app; a page of any other origin cannot, which is what the app's own `X-Frame-Options` or
 * policy protected against.
 */
function frameAncestorsHeader(
	frameAncestors: string[],
): Record<string, unknown> {
	return {
		handler: "headers",
		response: {
			deferred: true,
			add: {
				"Content-Security-Policy": [
					`frame-ancestors 'self' ${frameAncestors.join(" ")}`,
				],
			},
		},
	};
}

/** The panel's own route (its policy is its own): a plain reverse proxy. */
function route(
	host: string,
	upstream: RouteUpstream,
	ranges: string[] | null,
	/** Sign-in to apps is on: the name is held to https. */
	signIn: boolean,
	id?: string,
): Record<string, unknown> {
	return {
		...(id ? { "@id": id } : {}),
		match: [
			{
				host: [host],
				...(ranges ? { remote_ip: { ranges } } : {}),
			},
		],
		handle: [
			stripIdentity({ toNeod: true }),
			...(signIn ? [HSTS] : []),
			reverseProxy(upstream),
		],
		terminal: true,
	};
}

/** The route of an internal app that needs no sign-in at the gateway (`auth: "none"`): the panel can frame it (FA). */
function appRoute(
	host: string,
	upstream: RouteUpstream,
	ranges: string[] | null,
	frameAncestors: string[],
	sleep: Record<string, unknown>[],
	neod?: string,
): Record<string, unknown> {
	return {
		match: [
			{
				host: [host],
				...(ranges ? { remote_ip: { ranges } } : {}),
			},
		],
		handle: [
			stripIdentity({ toNeod: neod !== undefined }),
			frameAncestorsHeader(frameAncestors),
			...sleep,
			reverseProxy(upstream, true, neod),
		],
		terminal: true,
	};
}

/** The sign-in host: everything on it goes to neod's sign-in socket, which serves its few addresses and nothing else. */
function signInRoute(host: string, socket: string): Record<string, unknown> {
	return {
		match: [{ host: [host] }],
		handle: [
			stripIdentity(),
			HSTS,
			{
				handler: "reverse_proxy",
				upstreams: [{ dial: `unix/${socket}` }],
				headers: {
					request: {
						set: {
							"X-Neo-Listener": ["app-login"],
							"X-Forwarded-For": ["{http.vars.client_ip}"],
						},
					},
				},
				transport: {
					protocol: "http",
					dial_timeout: "2s",
					response_header_timeout: "10s",
				},
			},
		],
		terminal: true,
	};
}

/**
 * The headers that say who signed in, copied from the check's 2xx answer onto the request, each only when the answer has
 * it (the shape Caddy's own `forward_auth` produces). What a visitor sent under these names is gone before.
 */
const copyFromAnswer = (names: readonly string[]) =>
	names.map((name) => {
		const value = `{http.reverse_proxy.header.${name}}`;
		return {
			match: [{ not: [{ vars: { [value]: [""] } }] }],
			handle: [{ handler: "headers", request: { set: { [name]: [value] } } }],
		};
	});
const copyIdentity = copyFromAnswer(COPIED_HEADERS);

/**
 * Caddy's `reverse_proxy` takes off a request whatever its `Connection` header lists, also what was just copied from the
 * check's answer. So no name neod writes stays listed there. A whole entry goes that holds one: taking out only the name
 * could leave another one behind.
 */
const keepNames = (names: readonly string[]) => ({
	handler: "headers",
	request: {
		replace: {
			Connection: [
				{
					search_regexp: `(?i)[^,]*(${names.join("|")})[^,]*`,
					replace: "",
				},
			],
		},
	},
});
const keepCopiedNames = keepNames(COPIED_HEADERS);

/** The encoder of Caddy's default log: a line about a request keeps the method, the host, the status and what went wrong. */
const LOG_FILTER = {
	format: "filter",
	wrap: { format: "json" },
	fields: Object.fromEntries(
		["request>headers", "request>uri", "resp_headers", "headers"].map(
			(field) => [field, { filter: "delete" }],
		),
	),
};

/** Caddy's `logging`: the default log's encoder, and stack sleep's access log. */
function caddyLogging(sleep: SleepInput | undefined): {
	logging: Record<string, unknown>;
} {
	const logging = sleep ? sleepLogging(sleep.logPort) : undefined;
	const logs = (logging?.logs ?? {}) as Record<string, object>;
	return {
		logging: {
			logs: { ...logs, default: { ...logs.default, encoder: LOG_FILTER } },
		},
	};
}

/** A request to neo's service-auth listener: same loopback proxy shape for the well-known path and the auth subrequest. */
function svcAuthProxy(
	socket: string,
	set: Record<string, string[]>,
	remove: string[] = [],
): Record<string, unknown> {
	return {
		handler: "reverse_proxy",
		upstreams: [{ dial: `unix/${socket}` }],
		headers: {
			request: {
				set: {
					"X-Neo-Listener": [SVC_AUTH_LISTENER],
					"X-Forwarded-For": ["{http.vars.client_ip}"],
					"X-Forwarded-Host": ["{http.request.host}"],
					...set,
				},
				...(remove.length > 0 ? { delete: remove } : {}),
			},
		},
		// A hung listener must not hold every request open (Caddy's default is no timeout); both fail closed (502/504).
		transport: {
			protocol: "http",
			dial_timeout: "2s",
			response_header_timeout: "5s",
		},
	};
}

/**
 * The route of a desktop-only app (`auth: "neo"`): one `subroute` handler (M0, `desktop-forward-auth-spike.md` section 3).
 * 1. `/.well-known/neo-desktop/*` goes to neo's listener and never to the app (the ticket exchange).
 * 2. Everything else asks the listener first (`GET /check/address` with the original method, host, URI and upgrade). Only a 2xx
 *    continues; every other answer (and a dead, hung or garbling listener) is written to the client as it came and the
 *    app is never asked. The `handle_response` must match the 2xx class and nothing else: a matcher for 4xx or none at
 *    all is an authentication bypass (the denial matrix of the real-host spike sees both).
 * 3. The app, with the grant cookie stripped from its request, its own framing policy replaced by neo's `frame-ancestors`
 *    (FA, as every internal app).
 */
function desktopOnlyRoute(
	host: string,
	upstream: RouteUpstream,
	ranges: string[] | null,
	svcAuthSocket: string,
	frameAncestors: string[],
	sleep: Record<string, unknown>[],
	/** A `login` address: also neod's sign-in paths, and who signed in is handed to the app. */
	login = false,
	/** What the check is told this route was built for (`leads-to.ts`); null: nothing, undefined: not asked for. */
	leads?: string | null,
	neod?: string,
): Record<string, unknown> {
	const wellKnown = {
		match: [
			{
				path: [
					`${SVC_WELL_KNOWN}*`,
					...(login ? [`${LOGIN_WELL_KNOWN}*`] : []),
				],
			},
		],
		// A marked address keeps a visitor's `X-Neo-*` for the other neod: the one this listener reads goes here.
		handle: [
			svcAuthProxy(svcAuthSocket, {}, neod === undefined ? [] : ["X-Neo-Uri"]),
		],
		terminal: true,
	};
	const authCheck = {
		...svcAuthProxy(
			svcAuthSocket,
			{
				"X-Forwarded-Method": ["{http.request.method}"],
				"X-Forwarded-Upgrade": ["{http.request.header.Upgrade}"],
				// The address as it was asked for: open paths and where a sign-in ends go by it. Every protected route
				// writes it, so an address whose sign-in changed is served rightly by the route that is still loaded.
				"X-Neo-Uri": ["{http.request.uri}"],
				...(leads ? { [LEADS_TO_HEADER]: [leads] } : {}),
			},
			// a visitor's own never reaches the check: a marked address keeps a visitor's `X-Neo-*` for the other neod
			!leads && (leads === null || neod !== undefined) ? [LEADS_TO_HEADER] : [],
		),
		rewrite: { method: "GET", uri: CHECK_PATH },
		handle_response: [
			{
				match: { status_code: [2] },
				// Caddy's own adapter output for the 2xx case: a route with a no-op handler, so continuing does not
				// depend on an unspecified edge of an empty `routes`.
				routes: [
					{ handle: [{ handler: "vars" }] },
					// this neod's pass and who it says signed in are not for another neod
					...(login && neod === undefined ? copyIdentity : []),
				],
			},
		],
	};
	return {
		match: [
			{
				host: [host],
				...(ranges ? { remote_ip: { ranges } } : {}),
			},
		],
		handle: [
			stripIdentity({ toNeod: neod !== undefined }),
			...(login ? [keepCopiedNames] : []),
			{
				handler: "subroute",
				routes: [
					wellKnown,
					{
						handle: [
							authCheck,
							frameAncestorsHeader(frameAncestors),
							// Only after the grant check: whoever may not use the app cannot wake it either.
							...sleep,
							reverseProxy(upstream, true, neod),
						],
						terminal: true,
					},
				],
			},
		],
		terminal: true,
	};
}

/** The page of an address with neod's sign-in, for when neod or its app does not answer. */
const appDown = (name: string): PageDef => ({
	status: 502,
	code: "502",
	title: `${name} can’t be reached`,
	host: "",
	line: "neod may be restarting, or the app is stopped.",
	next: "This page tries again by itself.",
	plain: `${name} cannot be reached`,
	html: downPage(name),
});

/** The server's `errors`: an app that does not answer (502, 503, 504) gets a page instead of Caddy's empty body. */
function errorRoutes(
	def: typeof UPSTREAM_DOWN,
	frameAncestors: readonly string[] | null,
	/** The internal server's: a failure of neo's sign-in check (its listener socket) is not the app's. */
	svcAuthSocket?: string,
	/** The internal server's: the sign-in host has no app behind it. */
	signInSocket?: string,
	/** The internal server's: the addresses with neod's sign-in, which have one page for whatever does not answer. */
	signInApps: ReadonlyArray<{ host: string; name: string }> = [],
): Record<string, unknown> {
	return {
		routes: [
			...(signInSocket === undefined
				? []
				: pageRoutes(SIGN_IN_DOWN, null, {
						expression: authDownExpression(signInSocket),
					})),
			// before the page about neod's check: to whoever uses the app it is one thing, that it cannot be reached
			...signInApps.flatMap(({ host, name }) =>
				pageRoutes(appDown(name), frameAncestors, {
					host: [host],
					expression: UPSTREAM_DOWN_EXPRESSION,
				}),
			),
			...(svcAuthSocket === undefined
				? []
				: pageRoutes(AUTH_DOWN, frameAncestors, {
						expression: authDownExpression(svcAuthSocket),
					})),
			...pageRoutes(def, frameAncestors, {
				expression: UPSTREAM_DOWN_EXPRESSION,
			}),
		],
	};
}

/**
 * The client networks a refusal tells apart, most specific first; "other" is whatever matched none. The LAN's own network
 * comes before the other private ranges (it is inside them) and is there only when the gateway knows it.
 */
function clientKinds(lanCidr: string | null | undefined): ReadonlyArray<{
	kind: ClientKind;
	match: Record<string, unknown>;
}> {
	return [
		{ kind: "tailnet", match: { remote_ip: { ranges: [TAILNET_CIDR] } } },
		...(lanCidr
			? [{ kind: "lan" as const, match: { remote_ip: { ranges: [lanCidr] } } }]
			: []),
		{ kind: "private", match: { remote_ip: { ranges: PRIVATE_RANGES } } },
		{ kind: "other", match: {} },
	];
}

/**
 * What a client gets for a name whose access (`remote_ip`) did not admit it: the name exists, so it is a 403 that says
 * so and which kind of network this request came from (not who may open it, not what is behind it), never the generic
 * 404 of a name nobody serves. It stands after every app route, so a client that is admitted never reaches it.
 */
function refusalRoute(
	route: GatewayRoute,
	host: string,
	frameAncestors: readonly string[],
	lanCidr: string | null | undefined,
): Record<string, unknown> | null {
	if (route.access.kind === "any") return null;
	return {
		match: [{ host: [host] }],
		handle: [
			{
				handler: "subroute",
				routes: clientKinds(lanCidr).flatMap(({ kind, match }) =>
					pageRoutes(refusal(host, kind), frameAncestors, { ...match }),
				),
			},
		],
		terminal: true,
	};
}

const HTTPS_ORIGIN =
	/^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;

const TUNNEL_HOST =
	/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** A name that tells the app who signed in, while the feature that names anybody is off. */
const CLOSED = {
	handler: "static_response",
	status_code: "403",
	body: "neod does not serve this address right now.",
};

/**
 * What a checked public address does before the app. Cloudflare's headers reach the check as Cloudflare set them, but for
 * the e-mail: the check reads the signed pass alone. Only a 2xx answer goes on, and then everything of Cloudflare's and
 * of neod's is taken off the request once more and written from the answer. Every other answer, and a listener that is
 * down or hangs, ends there.
 */
function publicCheck(
	svcAuthSocket: string,
	/** What this route was built for (`leads-to.ts`); null: the header is taken off the question. */
	leads: string | null,
): Record<string, unknown>[] {
	return [
		stripIdentity({ cloudflareAccess: true }),
		keepNames(PUBLIC_COPIED_HEADERS),
		{
			handler: "headers",
			request: { delete: ["Cf-Access-Authenticated-User-Email"] },
		},
		{
			...svcAuthProxy(
				svcAuthSocket,
				{
					"X-Forwarded-Method": ["{http.request.method}"],
					"X-Neo-Uri": ["{http.request.uri}"],
					...(leads ? { [LEADS_TO_HEADER]: [leads] } : {}),
				},
				leads ? [] : [LEADS_TO_HEADER],
			),
			rewrite: { method: "GET", uri: PUBLIC_CHECK_PATH },
			handle_response: [
				{
					match: { status_code: [2] },
					routes: [
						{ handle: [{ handler: "vars" }] },
						{ handle: [stripIdentity()] },
						...copyFromAnswer(PUBLIC_COPIED_HEADERS),
					],
				},
			],
		},
	];
}

/**
 * The `tunnel` server: loopback only, trusting `Cf-Connecting-Ip` from cloudflared (and nowhere else), every route sets
 * `X-Neo-Listener: tunnel` and the one client address itself (a value the client sent is overwritten), the last route
 * answers 404. No internal name is ever on it and no public name on the internal server (the builder refuses both).
 */
function tunnelServer(
	tunnel: CaddyTunnelInput,
	names: GatewayNames,
	/** Sign-in to apps is on: the panel's public name is held to https, and a checked name asks neod. */
	signIn: boolean,
	svcAuthSocket: string,
	sleep?: SleepInput,
	publicIdOf?: CaddyInput["publicIdOf"],
): Record<string, unknown> {
	mustBe(
		Number.isInteger(tunnel.port) && tunnel.port >= 1 && tunnel.port <= 65535,
		"the tunnel port",
	);
	mustBe(
		Number.isInteger(tunnel.ingressPort) &&
			tunnel.ingressPort >= 1 &&
			tunnel.ingressPort <= 65535,
		"the tunnel ingress port",
	);
	const zone = zoneOf(names);
	const seen = new Set<string>();
	for (const r of tunnel.routes) {
		mustBe(
			r.host.length <= 253 && TUNNEL_HOST.test(r.host),
			"a tunnel host name",
		);
		mustBe(
			r.host !== zone && !r.host.endsWith(`.${zone}`),
			"a tunnel name below the internal zone",
		);
		if (r.to.kind === "ingress")
			mustBe(
				r.host === tunnel.hooksHostname || r.host === tunnel.panelHostname,
				"an ingress route on a name that is neither the hooks nor the panel hostname",
			);
		// Each of the two public services has one name and one socket: the name reaches the socket, and nothing else does.
		for (const [kind, hostname, socket, what] of [
			["drop", tunnel.dropHostname, tunnel.dropSocket, "Drop"],
			["signin", tunnel.signinHostname, tunnel.signinSocket, "sign-in"],
		] as const) {
			if (r.to.kind === kind) {
				mustBe(
					r.host === hostname,
					`a ${what} route on a name that is not the ${what} hostname`,
				);
				mustBe(
					r.pathPrefix === null &&
						typeof socket === "string" &&
						/^\/[A-Za-z0-9._/-]{1,200}\.sock$/.test(socket) &&
						!socket.includes(".."),
					`the ${what} socket`,
				);
			} else
				mustBe(
					hostname == null || r.host !== hostname,
					`the ${what} hostname on a route that is not the ${what} route`,
				);
		}
		const key = `${r.host}${r.pathPrefix ?? ""}`;
		mustBe(!seen.has(key), "a tunnel name twice");
		seen.add(key);
	}
	const proxy = (
		dialTo: string,
		transport?: Record<string, unknown>,
	): Record<string, unknown> => ({
		handler: "reverse_proxy",
		upstreams: [{ dial: dialTo }],
		headers: {
			request: {
				set: {
					"X-Neo-Listener": ["tunnel"],
					"X-Forwarded-For": ["{http.vars.client_ip}"],
					// cloudflared is a trusted proxy here, so Caddy would keep whatever X-Forwarded-Host or -Proto the
					// visitor sent. The tunnel is reached through Cloudflare's TLS edge only, and the host is the one the
					// route's `host` matcher accepted, so both values are neo's own.
					"X-Forwarded-Proto": ["https"],
					"X-Forwarded-Host": ["{http.request.host}"],
				},
			},
		},
		stream_close_delay: STREAM_CLOSE_DELAY,
		...(transport ? { transport } : {}),
	});
	const routes = [...tunnel.routes]
		.sort(
			(a, b) =>
				a.host.localeCompare(b.host) ||
				(a.pathPrefix ?? "~").localeCompare(b.pathPrefix ?? "~"),
		)
		.map((r) => {
			const match = [
				{
					host: [r.host],
					...(r.pathPrefix ? { path: [`${r.pathPrefix}*`] } : {}),
				},
			];
			const asked = signIn && r.check !== undefined;
			if (!signIn && r.check?.tellApp)
				return { match, handle: [CLOSED], terminal: true };
			return {
				match,
				handle: [
					...(asked
						? publicCheck(
								svcAuthSocket,
								publicIdOf && r.to.kind === "upstream"
									? publicLeadsTo(publicIdOf(r.host), r.to.upstream)
									: null,
							)
						: // the panel's public name is the only one that leads to neod with neod's own page behind it
							[
								stripIdentity({
									cloudflareAccess: r.cloudflareAccess === true,
									toNeod: r.to.kind === "ingress" && r.pathPrefix === null,
								}),
							]),
					// the panel's public name
					...(signIn && r.to.kind === "ingress" && r.pathPrefix === null
						? [HSTS]
						: []),
					// after the check: whoever may not use the app cannot wake it either
					...(r.to.kind === "upstream"
						? sleepHandlers(
								sleep,
								`public:${r.host}`,
								asked ? PUBLIC_COPIED_HEADERS : [],
							)
						: []),
					r.to.kind === "ingress"
						? proxy(`127.0.0.1:${tunnel.ingressPort}`)
						: r.to.kind === "drop"
							? proxy(`unix/${tunnel.dropSocket}`)
							: r.to.kind === "signin"
								? proxy(`unix/${tunnel.signinSocket}`)
								: proxy(dial(r.to.upstream), upstreamTransport(r.to.upstream)),
				],
				terminal: true,
			};
		});
	return {
		listen: [`127.0.0.1:${tunnel.port}`],
		automatic_https: { disable: true },
		trusted_proxies: { source: "static", ranges: ["127.0.0.1/32", "::1/128"] },
		client_ip_headers: ["Cf-Connecting-Ip"],
		routes: [...routes, ...pageRoutes(TUNNEL_NOT_FOUND, null)],
		errors: errorRoutes(
			TUNNEL_UPSTREAM_DOWN,
			null,
			// a failure of neod's check is not the app's
			signIn && tunnel.routes.some((r) => r.check !== undefined)
				? svcAuthSocket
				: undefined,
		),
		...sleepServerLogs(
			tunnel.routes
				.filter((r) => sleep?.routes.has(`public:${r.host}`))
				.map((r) => r.host),
		),
	};
}

/** Builds the whole configuration for Caddy's `POST /load`. */
function leadsHeader(
	audienceOf: NonNullable<CaddyInput["audienceOf"]>,
	route: GatewayRoute,
	neod: string | undefined,
): string | null {
	const audience = audienceOf(route);
	return audience ? leadsTo(audience, route, neod) : null;
}

export function buildCaddyConfig(input: CaddyInput): CaddyConfig {
	mustBe(FILE_PATH.test(input.tokenFile), "the token file path");
	mustBe(FILE_PATH.test(input.storageRoot), "the storage path");
	mustBe(
		/^unix\/\/[A-Za-z0-9._/-]{1,200}\.sock$/.test(
			input.adminSocket.split("|")[0] ?? "",
		),
		"the admin socket",
	);
	mustBe(
		Number.isInteger(input.panelPort) &&
			input.panelPort >= 1 &&
			input.panelPort <= 65535,
		"the panel port",
	);
	for (const address of [input.listen.lan, input.listen.tailscale]) {
		mustBe(address === null || IPV4.test(address), "a listen address");
	}

	const svcAuthSocket = input.svcAuthSocket ?? SVC_AUTH_DEFAULT_SOCKET;
	mustBe(
		/^\/[A-Za-z0-9._/-]{1,200}\.sock$/.test(svcAuthSocket),
		"the service-auth socket",
	);
	const frameAncestors = input.panelOrigins ?? [panelOrigin(input.names)];
	mustBe(
		frameAncestors.length >= 1 &&
			frameAncestors.length <= 8 &&
			frameAncestors.every((o) => HTTPS_ORIGIN.test(o)),
		"the panel origins of the frame-ancestors",
	);

	const signInSocket = input.appLogin?.socket;
	if (signInSocket !== undefined)
		mustBe(
			/^\/[A-Za-z0-9._/-]{1,200}\.sock$/.test(signInSocket),
			"the sign-in socket",
		);

	const sleep = input.sleep?.routes.size ? input.sleep : undefined;
	if (sleep) {
		for (const socket of [sleep.wakerSocket, sleep.heartbeatSocket])
			mustBe(
				/^\/[A-Za-z0-9._/-]{1,100}\.sock$/.test(socket),
				"a socket of stack sleep",
			);
		mustBe(
			/^\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(sleep.markerDir) &&
				!sleep.markerDir.split("/").includes(".."),
			"the marker folder of stack sleep",
		);
		mustBe(
			Number.isInteger(sleep.logPort) &&
				sleep.logPort >= 1024 &&
				sleep.logPort <= 65535,
			"the log port of stack sleep",
		);
		for (const route of sleep.routes.values())
			mustBe(
				/^(private|public):[A-Za-z0-9._-]{1,64}$/.test(route.slot) &&
					route.ignore.every((path) => IGNORE_PATH.test(path)),
				"a sleeping route",
			);
	}

	const zone = zoneOf(input.names);
	const wildcard = `*.${zone}`;
	const addresses = [input.listen.lan, input.listen.tailscale].filter(
		(a): a is string => a !== null,
	);

	const issuers =
		input.issuer === "internal"
			? [{ module: "internal" }]
			: [
					{
						module: "acme",
						ca: ACME_CA[input.acmeCa],
						challenges: {
							dns: {
								provider: {
									name: "cloudflare",
									api_token: `{file.${input.tokenFile}}`,
								},
								resolvers: ["1.1.1.1"],
							},
						},
					},
				];

	// Looked at again here, whatever the store holds: a mark counts for an address that can be another neod only.
	const neodOf = (r: GatewayRoute): string | undefined => {
		const host = input.otherNeods?.get(r.id);
		return host !== undefined && otherNeodProblem(r, host, zone) === null
			? host
			: undefined;
	};

	const routes: Array<Record<string, unknown>> = [
		route(
			panelHost(input.names),
			{
				host: "127.0.0.1",
				port: input.panelPort,
				scheme: "http",
				tlsInsecure: false,
			},
			null,
			input.appLogin !== undefined,
			PANEL_ROUTE_ID,
		),
		...(input.appLogin
			? [
					signInRoute(
						internalHost(LOGIN_LABEL, input.names),
						input.appLogin.socket,
					),
				]
			: []),
		...[...input.routes]
			.sort((a, b) => a.label.localeCompare(b.label))
			.map((r) =>
				// Fail closed: only a value that is exactly "none" is served without the check, and never the VS Code route
				// (a shell behind it), whatever its stored auth says.
				r.auth === "none" && r.owner.kind !== "vscode"
					? appRoute(
							internalHost(r.label, input.names),
							r.upstream,
							accessRanges(r.access, input.lanCidr),
							frameAncestors,
							sleepHandlers(sleep, `private:${r.id}`),
							neodOf(r),
						)
					: desktopOnlyRoute(
							internalHost(r.label, input.names),
							r.upstream,
							accessRanges(r.access, input.lanCidr),
							svcAuthSocket,
							frameAncestors,
							sleepHandlers(
								sleep,
								`private:${r.id}`,
								r.auth === "login" ? COPIED_HEADERS : [],
							),
							r.auth === "login",
							input.audienceOf &&
								leadsHeader(input.audienceOf, r, input.otherNeods?.get(r.id)),
							neodOf(r),
						),
			),
		// A name whose access did not admit the client is a 403 that says so; only a name nobody serves is a 404.
		...[...input.routes]
			.sort((a, b) => a.label.localeCompare(b.label))
			.flatMap((r) => {
				const refused = refusalRoute(
					r,
					internalHost(r.label, input.names),
					frameAncestors,
					input.lanCidr,
				);
				return refused ? [refused] : [];
			}),
		...pageRoutes(NOT_FOUND, frameAncestors),
	];

	const apps: Record<string, unknown> = {
		tls: {
			certificates: {
				automate: input.unlockCertificate
					? [wildcard, panelHost(input.names)]
					: [wildcard],
			},
			automation: {
				policies: input.unlockCertificate
					? [
							{ subjects: [panelHost(input.names)], issuers },
							{ subjects: [wildcard], issuers },
						]
					: [{ subjects: [wildcard], issuers }],
			},
		},
	};
	// Caddy's own CA (tests, hosts without a domain) must not try to put its root into the system trust stores: that runs
	// `sudo`/`certutil` as the Caddy user. Clients get the root from `/var/lib/neo-caddy/data/pki/...` when they want it.
	if (input.issuer === "internal")
		apps.pki = { certificate_authorities: { local: { install_trust: false } } };
	const servers: Record<string, unknown> = {};
	if (addresses.length > 0) {
		servers.internal = {
			listen: addresses.map((a) => `${a}:443`),
			// One wildcard certificate, no certificate per name: a per-name certificate would also put every
			// name into the public certificate transparency logs. Redirects from port 80 stay on (Caddy's own).
			automatic_https: { disable_certificates: true },
			...(input.appLogin ? { max_header_bytes: CADDY_MAX_HEADER_BYTES } : {}),
			// Strict SNI: a handshake for a name outside the zone (or without a name) fails.
			tls_connection_policies: [{ match: { sni: [wildcard] } }],
			routes,
			errors: errorRoutes(
				UPSTREAM_DOWN,
				frameAncestors,
				svcAuthSocket,
				signInSocket,
				input.appLogin
					? input.routes
							.filter((r) => r.auth === "login")
							.sort((a, b) => a.label.localeCompare(b.label))
							.map((r) => ({
								host: internalHost(r.label, input.names),
								name: r.label,
							}))
					: [],
			),
			...sleepServerLogs(
				input.routes
					.filter((r) => sleep?.routes.has(`private:${r.id}`))
					.map((r) => internalHost(r.label, input.names))
					.sort(),
			),
		};
	}
	if (input.tunnel)
		servers.tunnel = tunnelServer(
			input.tunnel,
			input.names,
			input.appLogin !== undefined,
			svcAuthSocket,
			sleep,
			input.publicIdOf,
		);
	if (sleep)
		servers.sleep_heartbeat = sleepHeartbeatServer(sleep.heartbeatSocket);
	if (Object.keys(servers).length > 0) apps.http = { servers };

	return {
		admin: {
			listen: input.adminSocket,
			config: { persist: true },
		},
		storage: { module: "file_system", root: input.storageRoot },
		...caddyLogging(sleep),
		apps,
	};
}
