import { logoSvg } from "@neo/shared";
import type { AllowedPlaceholder } from "./placeholders.js";

// The pages the gateway itself answers with: a name nobody serves (404), a name that exists but whose access does not admit
// the client (403), an app that does not answer (502/503/504), and the refusals of neo's service-auth listener. One small
// self-contained HTML page for a browser (`Accept` has text/html) and a short plain-text body for everything else.
//
// The pages are built for Caddy's `static_response`, whose body and status are run through Caddy's placeholders: the page
// therefore has NO braces at all (no <style> block, no script: every style is an inline `style` attribute, light and dark
// through `light-dark()`), and the placeholder guard (placeholders.ts) refuses a brace anywhere but at the places listed
// in `pagePlaceholders`. The pages never name an upstream address and never show more of the client than its kind of
// network.

/** What Caddy replaces by the host of the request. A browser cannot send `<`, `>` or `"` in a Host (Go refuses it). */
export const HOST_PLACEHOLDER = "{http.request.host}";
/** What Caddy replaces by the status of the error it is handling. */
export const STATUS_PLACEHOLDER = "{http.error.status_code}";
/** The one matcher of the errors routes: an app that did not answer. */
export const UPSTREAM_DOWN_EXPRESSION =
	"{http.error.status_code} in [502, 503, 504]";
/**
 * The HTML page puts the host of the request into the page as Caddy gives it, and Caddy cannot escape. Go already refuses
 * a Host with `<`, `>` or `"` (400), but `&` and `'` get through; the HTML variant is therefore served only for a host of
 * letters, digits, dots and hyphens, and any other host gets the plain-text variant (which is not parsed as markup).
 */
export const SAFE_HOST_EXPRESSION =
	"{http.request.host}.matches('^[a-z0-9.-]+$')";
/** The matcher of the HTML variant of a page that shows the host of the request. */
const HTML_HOST_ONLY = (also?: string): string =>
	also ? `${also} && ${SAFE_HOST_EXPRESSION}` : SAFE_HOST_EXPRESSION;
export const UPSTREAM_DOWN_HTML_EXPRESSION = HTML_HOST_ONLY(
	UPSTREAM_DOWN_EXPRESSION,
);

/**
 * The matcher of a browser's request: `Accept` has text/html, in any case (Caddy's plain `header` matcher is
 * case-sensitive, so this is a regular expression; neo's own listener matches the same way, `/text\/html/i`).
 */
const ACCEPTS_HTML = {
	header_regexp: { Accept: { pattern: "(?i)text/html" } },
};

export function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

/** Text of a page; escaped here, except the two placeholders that Caddy fills in. */
const safe = (text: string): string =>
	text === HOST_PLACEHOLDER || text === STATUS_PLACEHOLDER
		? text
		: escapeHtml(text);

export interface PageDef {
	/** The HTTP status: a number, or `STATUS_PLACEHOLDER` for an errors route. */
	status: number | typeof STATUS_PLACEHOLDER;
	/** Shown as the badge: the status as text, or `STATUS_PLACEHOLDER`. */
	code: string;
	title: string;
	/** The host name shown: a literal one (escaped here) or `HOST_PLACEHOLDER`. */
	host: string;
	/** One sentence: what happened. */
	line: string;
	/** One sentence: what to do. */
	next: string;
	/** The whole plain-text body. */
	plain: string;
	/** The small label beside the badge (default: "neo gateway"); empty for pages the public sees from a sleeping app. */
	brand?: string;
	/** More of the HTML page, as it is: fixed text of neod's own. */
	extra?: string;
	/** neod's logo at the top, drawn in the page: for the pages of signing in. */
	logo?: boolean;
	/** The whole HTML page, for one that has a look of its own. No brace in it: Caddy would read a placeholder. */
	html?: string;
}

// neo's own colours (the web app's tokens): dark by default, the light set where the browser prefers it.
const light = (prop: string, lightValue: string, darkValue: string): string =>
	`${prop}:${darkValue};${prop}:light-dark(${lightValue},${darkValue})`;
const BG = light("background", "#fafafa", "#000");
const SURFACE = light("background", "#fff", "#0a0a0a");
const SURFACE_2 = light("background", "#f4f4f5", "#111");
const LINE = light("border-color", "#e6e6e8", "#242424");
const FG = light("color", "#0a0a0a", "#ededed");
const FG_2 = light("color", "#575757", "#a1a1a1");
const FG_3 = light("color", "#717171", "#7e7e7e");
const ACCENT = light("color", "#0b63e5", "#4f95ff");
const ACCENT_LINE = light("border-color", "#0b63e5", "#4f95ff");
const ACCENT_EDGE = light("border-left-color", "#0b63e5", "#4f95ff");
const MONO = "font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace";

/**
 * The HTML of a page. No external asset, and no script unless the caller passes one (only neo's own service-auth listener
 * does, under a hash in its policy; a page of Caddy's `static_response` has none and no braces). It passes
 * `default-src 'none'; style-src-attr 'unsafe-inline'`. An empty `host` leaves the host chip out.
 */
export function pageHtml(
	def: PageDef,
	script?: string,
	extra = def.extra ?? "",
): string {
	const host = safe(def.host);
	const title = safe(def.title);
	return [
		`<!doctype html><html lang="en" style="color-scheme:dark;color-scheme:light dark">`,
		`<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>`,
		`<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;${BG};${FG}">`,
		`<main style="width:100%;max-width:480px;box-sizing:border-box;padding:28px;border:1px solid;border-radius:12px;${SURFACE};${LINE}">`,
		def.logo ? `<p style="margin:0 0 22px">${logoSvg(30)}</p>` : "",
		`<div style="display:flex;align-items:center;gap:10px;margin-bottom:18px"><span style="${MONO};font-size:13px;font-weight:600;padding:2px 8px;border:1px solid;border-radius:999px;${ACCENT};${ACCENT_LINE}">${safe(def.code)}</span><span style="font-size:13px;${FG_3}">${safe(def.brand ?? "neod gateway")}</span></div>`,
		`<h1 style="margin:0 0 12px;font-size:22px;line-height:1.25;font-weight:600">${title}</h1>`,
		def.host === ""
			? ""
			: `<p style="margin:0 0 14px"><span style="${MONO};font-size:13px;padding:3px 8px;border:1px solid;border-radius:6px;word-break:break-all;${SURFACE_2};${LINE}">${host}</span></p>`,
		`<p style="margin:0 0 18px;${FG_2}">${safe(def.line)}</p>`,
		`<p style="margin:0;padding:12px 14px;border:1px solid;border-left:3px solid;border-radius:8px;font-size:14px;${SURFACE_2};${LINE};${ACCENT_EDGE}"><strong style="${ACCENT}">Next</strong> ${safe(def.next)}</p>`,
		`${extra}</main>${script === undefined ? "" : `<script>${script}</script>`}</body></html>`,
	].join("");
}

function headersOf(
	kind: "html" | "text",
	frameAncestors: readonly string[] | null,
): Record<string, string[]> {
	const base: Record<string, string[]> = {
		"Content-Type": [
			kind === "html"
				? "text/html; charset=utf-8"
				: "text/plain; charset=utf-8",
		],
		"Cache-Control": ["no-store"],
		"X-Content-Type-Options": ["nosniff"],
		Vary: ["Accept"],
	};
	if (kind === "text") return base;
	const ancestors =
		frameAncestors && frameAncestors.length > 0
			? frameAncestors.join(" ")
			: "'none'";
	return {
		...base,
		"Content-Security-Policy": [
			`default-src 'none'; style-src-attr 'unsafe-inline'; frame-ancestors ${ancestors}`,
		],
		"Referrer-Policy": ["no-referrer"],
	};
}

/**
 * The two routes of one page: the HTML one (the request accepts text/html) first, then the plain-text one. `base` is
 * what both need to match besides that (a client network, an error expression); empty: they match every request that
 * reaches them.
 */
export function pageRoutes(
	def: PageDef,
	frameAncestors: readonly string[] | null,
	base: Record<string, unknown> = {},
): Array<Record<string, unknown>> {
	const handler = (body: string, kind: "html" | "text") => ({
		handler: "static_response",
		status_code: def.status,
		headers: headersOf(kind, frameAncestors),
		body,
	});
	const hasBase = Object.keys(base).length > 0;
	// a page that shows the host of the request is HTML only for a host that needs no escaping (SAFE_HOST_EXPRESSION)
	const htmlBase =
		def.host === HOST_PLACEHOLDER
			? {
					...base,
					expression: HTML_HOST_ONLY(
						typeof base.expression === "string" ? base.expression : undefined,
					),
				}
			: base;
	return [
		{
			match: [{ ...htmlBase, ...ACCEPTS_HTML }],
			handle: [handler(def.html ?? pageHtml(def), "html")],
			terminal: true,
		},
		{
			...(hasBase ? { match: [base] } : {}),
			handle: [handler(def.plain, "text")],
			terminal: true,
		},
	];
}

// ---- the pages -------------------------------------------------------------------------------------------------------

/** A name nobody serves, on the internal listener. */
export const NOT_FOUND: PageDef = {
	status: 404,
	code: "404",
	title: "No app at this name",
	host: HOST_PLACEHOLDER,
	line: "Nothing is published under this name. It may have been removed or switched off, or the address is mistyped.",
	next: "Check the spelling, or open neod and look at the Publishing tab of the stack that should serve it.",
	plain: "No app at this name",
};

/** A name nobody serves, on the tunnel (the public visitors of a Cloudflare name). */
export const TUNNEL_NOT_FOUND: PageDef = {
	status: 404,
	code: "404",
	title: "No app at this name",
	host: HOST_PLACEHOLDER,
	line: "Nothing is published under this address.",
	next: "Check the address, or ask whoever gave it to you.",
	plain: "No app at this name",
};

/** The app behind a name does not answer (the errors routes of both servers). */
export const UPSTREAM_DOWN: PageDef = {
	status: STATUS_PLACEHOLDER,
	code: STATUS_PLACEHOLDER,
	title: "The app is not answering",
	host: HOST_PLACEHOLDER,
	line: "The gateway could not get an answer from the app behind this name. It may be starting, restarting or stopped.",
	next: "Try again in a moment. If it stays like this, check the app in neod.",
	plain: "The app behind this name is not answering",
};

export const TUNNEL_UPSTREAM_DOWN: PageDef = {
	...UPSTREAM_DOWN,
	next: "Try again in a moment.",
};

/**
 * neo's sign-in check (the service-auth listener of a desktop-only name) did not answer. The app was never asked: the
 * request fails closed, and this page says whose fault it is.
 */
export const AUTH_DOWN: PageDef = {
	status: STATUS_PLACEHOLDER,
	code: STATUS_PLACEHOLDER,
	title: "neod's sign-in is unavailable",
	host: HOST_PLACEHOLDER,
	line: "neod could not check whether you may open this app, so it was not opened. The app itself was not asked.",
	next: "Try again in a moment. If it stays like this, check that neod is running.",
	plain: "neod's sign-in is unavailable",
};

/** The sign-in host when neod does not answer behind it; it tries again by itself. */
export const SIGN_IN_DOWN: PageDef = {
	status: 502,
	code: "502",
	title: "The sign-in can’t be reached",
	host: "",
	line: "neod may be restarting.",
	next: "This page tries again by itself.",
	plain: "The sign-in cannot be reached",
	// the logo names neod; no label beside the status
	brand: "",
	logo: true,
	extra: '<meta http-equiv="refresh" content="10">',
};

/**
 * The matcher of the errors that come from the sign-in check: the upstream that failed is neo's listener socket. Caddy
 * keeps `{http.reverse_proxy.upstream.hostport}` (the dialled path of a Unix upstream) for the errors routes.
 */
export const authDownExpression = (svcAuthSocket: string): string =>
	`${UPSTREAM_DOWN_EXPRESSION} && {http.reverse_proxy.upstream.hostport} == '${svcAuthSocket}'`;

/**
 * The kinds of client network a refusal tells apart: the answer says which one this request came from. `lan` is the
 * host's own LAN network (known only when the gateway knows it); `private` any other private range.
 */
export type ClientKind = "tailnet" | "lan" | "private" | "other";

const VIA: Record<ClientKind, string> = {
	tailnet: "over Tailscale",
	lan: "from the LAN",
	private: "from another private network",
	other: "from another network",
};

/**
 * A name that exists but whose access does not admit this client: 403, never the generic 404. It says only that the name
 * exists and is limited to certain networks (not which, and not what is behind it), which kind of network this request
 * came from, and what to do.
 */
export function refusal(host: string, client: ClientKind): PageDef {
	const line = `This name exists, but it is only open to certain networks. This request came ${VIA[client]}.`;
	const next = [
		"Change this name's access in neod.",
		client === "tailnet"
			? "If this device is on the LAN but the request arrives over Tailscale, the name's DNS points at the NUC's Tailscale address."
			: "",
		"Or connect from a network the name allows.",
	]
		.filter(Boolean)
		.join(" ");
	return {
		status: 403,
		code: "403",
		title: "Not reachable from this network",
		host,
		line,
		next,
		plain: `Forbidden: ${host} exists, but it is only open to certain networks. This request came ${VIA[client]}. ${next}`,
	};
}

/**
 * What neo's service-auth listener answers a desktop-only host that refuses a request (401: no grant, open it from the
 * desktop; 403: refused; 404). The listener writes them itself, with the host it was told (`host`, escaped here; empty
 * when it was not a valid one).
 */
export function desktopRefusal(
	status: 401 | 403 | 404,
	host: string,
	reason?: string,
): PageDef {
	const page = refusalOf(status, host);
	// the one refusal the owner can do something about, so it says what it is
	if (reason !== "other-network") return page;
	return {
		...page,
		line: "This app was opened over another network than neod.",
		next: "Reach neod and its apps over the same network, then open the app from the neod desktop.",
		plain:
			"Refused by neod: this app was opened over another network than neod.",
	};
}

function refusalOf(status: 401 | 403 | 404, host: string): PageDef {
	if (status === 401)
		return {
			status,
			code: "401",
			title: "Open this app from the neod desktop",
			host,
			line: "This app is only available inside the neod desktop, and this window has no sign-in for it.",
			next: "Open neod and launch the app from its desktop.",
			plain: "Open this app from the neod desktop.",
		};
	if (status === 403)
		return {
			status,
			code: "403",
			title: "Refused by neod",
			host,
			line: "neod did not accept this request for this app.",
			next: "Open the app from the neod desktop.",
			plain: "Refused by neod",
		};
	return {
		status,
		code: "404",
		title: "Not found",
		host,
		line: "neod has nothing at this address.",
		next: "Open the app from the neod desktop.",
		plain: "Not found",
	};
}

/** The pages that carry a placeholder, as the guard's allowlist (the body of each is a fixed string). */
export function pagePlaceholders(
	svcAuthSocket: string,
	signInSocket?: string,
): AllowedPlaceholder[] {
	const server = "apps.http.servers.*";
	const handler = "handle.*[handler=static_response]";
	const entries: AllowedPlaceholder[] = [];
	for (const def of [NOT_FOUND, TUNNEL_NOT_FOUND])
		for (const body of [pageHtml(def), def.plain])
			entries.push({
				path: `${server}.routes.*.${handler}.body`,
				value: body,
			});
	for (const def of [UPSTREAM_DOWN, TUNNEL_UPSTREAM_DOWN, AUTH_DOWN]) {
		for (const body of [pageHtml(def), def.plain])
			entries.push({
				path: `${server}.errors.routes.*.${handler}.body`,
				value: body,
			});
	}
	entries.push(
		{
			path: `${server}.errors.routes.*.${handler}.status_code`,
			value: STATUS_PLACEHOLDER,
		},
		...[
			UPSTREAM_DOWN_EXPRESSION,
			UPSTREAM_DOWN_HTML_EXPRESSION,
			authDownExpression(svcAuthSocket),
			HTML_HOST_ONLY(authDownExpression(svcAuthSocket)),
			...(signInSocket === undefined ? [] : [authDownExpression(signInSocket)]),
		].map((value) => ({
			path: `${server}.errors.routes.*.match.*.expression`,
			value,
		})),
		// the HTML variant of a page that shows the request's host: only for a host that needs no escaping
		{
			path: `${server}.routes.*.match.*.expression`,
			value: SAFE_HOST_EXPRESSION,
		},
	);
	return entries;
}
