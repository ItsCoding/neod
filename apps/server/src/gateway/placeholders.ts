import { NeoError } from "@neo/shared";
import {
	COPIED_HEADERS,
	PUBLIC_COPIED_HEADERS,
} from "../app-login/identity.js";
import { SVC_AUTH_DEFAULT_SOCKET } from "./caddy-config.js";
import { pagePlaceholders } from "./pages.js";

/**
 * Caddy expands `{env.*}`, `{file.*}` and many more placeholders in most string fields of its configuration. A string of
 * the owner's (a label, a domain, an upstream) that carried a `{` could therefore read the environment or a file as the
 * user `neo-caddy` (S2). Every schema that feeds the builder refuses `{` and `}`; this is the second line: it walks the
 * finished configuration and refuses anything with a brace, in a value or in a key, except the placeholders the builder
 * writes itself, at the places it writes them.
 */
export interface AllowedPlaceholder {
	/**
	 * Where the placeholder may stand: the keys and array indexes from the root, joined by dots. A segment is a literal
	 * key, `*` for exactly one key or index, or `*[name=value]` for one key or index whose value is an object that has
	 * the property `name` equal to `value` (used to say "of a reverse_proxy handler").
	 */
	path: string;
	/** The whole string; a placeholder inside a longer string is never allowed. */
	value: string;
	/** `value` is a key of the object at `path`, not the string there. */
	key?: true;
}

/** The file the DNS token is written to (S4). */
export const DEFAULT_TOKEN_FILE = "/var/lib/neo-gateway/caddy/cf-dns-token";

const TOKEN_PATH =
	"apps.tls.automation.policies.*.issuers.*.challenges.dns.provider.api_token";
const FORWARDED_FOR =
	"apps.http.servers.*.routes.*.handle.*[handler=reverse_proxy].headers.request.set.X-Forwarded-For.*";

/** The tunnel server sets `X-Forwarded-Host` to the request host on its own reverse_proxy handlers, and nowhere else. */
const TUNNEL_FORWARDED_HOST =
	"apps.http.servers.tunnel.routes.*.handle.*[handler=reverse_proxy].headers.request.set.X-Forwarded-Host.*";

const SUBROUTE =
	"apps.http.servers.*.routes.*.handle.*[handler=subroute].routes";
const set = (route: string, key: string) =>
	`${SUBROUTE}.${route}.headers.request.set.${key}.*`;

/**
 * The placeholders of a desktop-only route (`auth: "neo"`, spike section 3), bound to the handler positions of its
 * `subroute`: route 0 handler `reverse_proxy` is the well-known proxy, route 1 handler 0 the auth subrequest, handler 1
 * the `headers` handler with neo's `frame-ancestors` (no placeholder), handler 2 the app. The same placeholder at any
 * other place is refused.
 */
export const FORWARD_AUTH_PLACEHOLDERS: readonly AllowedPlaceholder[] = [
	// the app is wherever stack sleep leaves it in route 1: any reverse_proxy of that route (the value is a constant)
	...[
		"0.handle.*[handler=reverse_proxy]",
		"1.handle.*[handler=reverse_proxy]",
	].map((route) => ({
		path: set(route, "X-Forwarded-For"),
		value: "{http.vars.client_ip}",
	})),
	...["0.handle.*[handler=reverse_proxy]", "1.handle.0"].map((route) => ({
		path: set(route, "X-Forwarded-Host"),
		value: "{http.request.host}",
	})),
	{
		path: set("1.handle.0", "X-Forwarded-Method"),
		value: "{http.request.method}",
	},
	{
		path: set("1.handle.0", "X-Forwarded-Upgrade"),
		value: "{http.request.header.Upgrade}",
	},
	// the address that was asked for; and on a `login` address who signed in, copied from the check's answer
	{
		path: set("1.handle.0", "X-Neo-Uri"),
		value: "{http.request.uri}",
	},
	...COPIED_HEADERS.flatMap((name): AllowedPlaceholder[] => {
		const copy = `${SUBROUTE}.1.handle.0.handle_response.*.routes.*`;
		const value = `{http.reverse_proxy.header.${name}}`;
		return [
			{ path: `${copy}.match.*.not.*.vars`, value, key: true },
			{
				path: `${copy}.handle.*[handler=headers].request.set.${name}.*`,
				value,
			},
		];
	}),
];

/**
 * The subrequest of a checked public address (tunnel server): what it was asked with, and what is copied to the app from
 * a 2xx answer. `X-Forwarded-For` and `-Host` are allowed like those of every tunnel proxy.
 */
const CHECK_PROXY =
	"apps.http.servers.tunnel.routes.*.handle.*[handler=reverse_proxy]";
const PUBLIC_CHECK_PLACEHOLDERS: readonly AllowedPlaceholder[] = [
	{
		path: `${CHECK_PROXY}.headers.request.set.X-Forwarded-Method.*`,
		value: "{http.request.method}",
	},
	{
		path: `${CHECK_PROXY}.headers.request.set.X-Neo-Uri.*`,
		value: "{http.request.uri}",
	},
	...PUBLIC_COPIED_HEADERS.flatMap((name): AllowedPlaceholder[] => {
		const copy = `${CHECK_PROXY}.handle_response.*.routes.*`;
		const value = `{http.reverse_proxy.header.${name}}`;
		return [
			{ path: `${copy}.match.*.not.*.vars`, value, key: true },
			{
				path: `${copy}.handle.*[handler=headers].request.set.${name}.*`,
				value,
			},
		];
	}),
];

/** The gate of a sleeping stack (caddy-sleep.ts): in a subroute switched by the marker file, on a route of its own or in route 1 of a desktop-only `subroute`. */
const SLEEP_GATE_PLACEHOLDERS: readonly AllowedPlaceholder[] = [
	"apps.http.servers.*.routes.*.handle.*[handler=subroute].routes.0.handle.*[handler=reverse_proxy]",
	`${SUBROUTE}.1.handle.*[handler=subroute].routes.0.handle.*[handler=reverse_proxy]`,
].flatMap((handler) => [
	{
		path: `${handler}.rewrite.uri`,
		value: "/wake{http.request.uri.path}?",
	},
	...[
		["X-Neo-Wake-Method", "{http.request.method}"],
		["X-Neo-Wake-Client", "{http.vars.client_ip}"],
		["X-Neo-Wake-Upgrade", "{http.request.header.Upgrade}"],
	].map(([header, value]) => ({
		path: `${handler}.headers.request.set.${header}.*`,
		value: value as string,
	})),
]);

/**
 * The two placeholders of the configuration, for a token file: the DNS provider's `api_token`, and the client address as
 * the value of `X-Forwarded-For` on a reverse_proxy handler (the builder sets it on every proxied route; phase 3's tunnel
 * server sets the client address the same way).
 */
export const caddyPlaceholders = (
	tokenFile: string,
	svcAuthSocket: string = SVC_AUTH_DEFAULT_SOCKET,
	signInSocket?: string,
): readonly AllowedPlaceholder[] => [
	{ path: TOKEN_PATH, value: `{file.${tokenFile}}` },
	{ path: FORWARDED_FOR, value: "{http.vars.client_ip}" },
	{ path: TUNNEL_FORWARDED_HOST, value: "{http.request.host}" },
	...FORWARD_AUTH_PLACEHOLDERS,
	...SLEEP_GATE_PLACEHOLDERS,
	...PUBLIC_CHECK_PLACEHOLDERS,
	// the fallback pages: the host and the status of the request, inside the fixed body of a page (pages.ts)
	...pagePlaceholders(svcAuthSocket, signInSocket),
];

/** `caddyPlaceholders` for the production token file; phase 3 passes the same list. */
export const CADDY_PLACEHOLDERS: readonly AllowedPlaceholder[] =
	caddyPlaceholders(DEFAULT_TOKEN_FILE);

function segmentMatches(pattern: string, key: string, node: unknown): boolean {
	if (pattern === "*") return true;
	const m = /^\*\[([A-Za-z_]+)=([A-Za-z0-9_.-]+)\]$/.exec(pattern);
	if (m) {
		return (
			typeof node === "object" &&
			node !== null &&
			(node as Record<string, unknown>)[m[1] as string] === m[2]
		);
	}
	return pattern === key;
}

function allowedAt(
	allowed: readonly AllowedPlaceholder[],
	keys: string[],
	chain: unknown[],
	value: string,
	isKey = false,
): boolean {
	return allowed.some((entry) => {
		if (entry.value !== value || Boolean(entry.key) !== isKey) return false;
		const patterns = entry.path.split(".");
		if (patterns.length !== keys.length) return false;
		return patterns.every((pattern, i) =>
			segmentMatches(pattern, keys[i] as string, chain[i]),
		);
	});
}

const hasBrace = (text: string) => text.includes("{") || text.includes("}");

/**
 * Throws unless the only `{` and `}` in `config` are the allowed placeholders at their paths. Runs before every
 * `POST /load`. The message names the path, never the value.
 */
export function assertNoPlaceholders(
	config: unknown,
	allowed: readonly AllowedPlaceholder[],
): void {
	const refuse = (keys: string[]): never => {
		throw new NeoError(
			"INTERNAL",
			`The gateway configuration has a placeholder or a brace at ${keys.join(".") || "(root)"}; it was not loaded`,
		);
	};
	const walk = (node: unknown, keys: string[], chain: unknown[]): void => {
		if (typeof node === "string") {
			if (hasBrace(node) && !allowedAt(allowed, keys, chain, node))
				refuse(keys);
			return;
		}
		if (Array.isArray(node)) {
			node.forEach((item, i) => {
				walk(item, [...keys, String(i)], [...chain, item]);
			});
			return;
		}
		if (typeof node === "object" && node !== null) {
			for (const [key, item] of Object.entries(node)) {
				if (hasBrace(key) && !allowedAt(allowed, keys, chain, key, true))
					refuse([...keys, key]);
				walk(item, [...keys, key], [...chain, item]);
			}
		}
	};
	walk(config, [], []);
}
