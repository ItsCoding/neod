import type { IncomingHttpHeaders } from "node:http";
import { grantCookieOf } from "../desktop/grants.js";

// What the gate, the sign-in host and the panel's side of the hop read from a request, and the cookies they write.

/** One per pending sign-in, on the app's host: its secret. */
export const BINDING_COOKIE = "__Host-neo_login";
/** One per hop, on the sign-in host: its secret. */
export const HOP_COOKIE = "__Host-neo_hop";
/** On the sign-in host: this browser used the owner's way. It carries no right; it spares a click. */
export const WAY_COOKIE = "__Host-neo_way";
/** On the app's host, for a minute after a sign-in: how many automatic rounds led to it. */
export const ROUND_COOKIE = "__Host-neo_round";

export const setCookie = (name: string, value: string, maxAgeS: number) =>
	`${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}`;
export const clearCookie = (name: string) => setCookie(name, "", 0);

export const header = (
	headers: IncomingHttpHeaders,
	name: string,
): string | undefined => {
	const value = headers[name];
	return typeof value === "string" ? value : undefined;
};

/** The value of a cookie; null when it is missing, empty or there twice. */
export function cookieOf(
	headers: IncomingHttpHeaders,
	name: string,
): string | null {
	const found = grantCookieOf(header(headers, "cookie"), name);
	return found === "duplicate" ? null : found.value;
}

/** A query value that was given once; an empty string otherwise. */
export const one = (query: unknown, name: string): string => {
	const value = (query as Record<string, unknown> | null | undefined)?.[name];
	return typeof value === "string" ? value : "";
};

/**
 * Somebody opening a page in a tab, the only request that is sent through a sign-in: a top-level navigation with `GET` or
 * `HEAD`. A browser that sends no fetch metadata counts for a `GET` that asks for HTML.
 */
export function isPageView(
	method: string,
	headers: IncomingHttpHeaders,
): boolean {
	if (method !== "GET" && method !== "HEAD") return false;
	const mode = header(headers, "sec-fetch-mode");
	const dest = header(headers, "sec-fetch-dest");
	if (mode !== undefined || dest !== undefined)
		return mode === "navigate" && dest === "document";
	return (
		method === "GET" && /\btext\/html\b/i.test(header(headers, "accept") ?? "")
	);
}

export const isInFrame = (headers: IncomingHttpHeaders) =>
	["iframe", "frame", "embed", "object"].includes(
		header(headers, "sec-fetch-dest") ?? "",
	);

const MAX_RETURN = 8192;

/** Where a sign-in ends: the path and query that were asked for, and never another origin. */
export function returnPath(uri: string): string {
	const safe =
		uri.length <= MAX_RETURN &&
		uri.startsWith("/") &&
		!uri.startsWith("//") &&
		!uri.startsWith("/\\") &&
		/^[\u0020-\u005b\u005d-\u007e]*$/.test(uri);
	return safe ? uri : "/";
}

// plain letters only, no empty part: nothing an app could read as another path than the one compared here
const PLAIN_PATH = /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*$/;

/**
 * Whether the request is for a path that stays open. Compared as sent: an escape, a `.` or `..` part, a doubled slash or
 * another case is not the open path.
 */
export function isOpenPath(open: readonly string[], uri: string): boolean {
	const path = uri.split("?", 1)[0] ?? "";
	if (!PLAIN_PATH.test(path)) return false;
	if (path.split("/").some((part) => part === "." || part === ".."))
		return false;
	return open.some((rule) =>
		rule.endsWith("/*") ? path.startsWith(rule.slice(0, -1)) : path === rule,
	);
}
