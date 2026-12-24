import { STATUS_CODES } from "node:http";
import type { Socket } from "node:net";
import { INSECURE_SESSION_COOKIE, SESSION_COOKIE } from "./auth/sessions.js";

// How much a request may carry in its headers on the panel and the sign-in host. An app on a neighbour name can set
// cookies for the whole zone, and the browser then sends them here too, so Node's 16 KiB is soon used up and the panel
// would be out of reach with a bare error until somebody cleared the browser by hand.

export const MAX_HEADER_BYTES = 64 * 1024;

/**
 * The panel's cookies a full jar costs: the sign-in of this browser. What marks it as a known device stays.
 */
export const PANEL_COOKIES = [SESSION_COOKIE, INSECURE_SESSION_COOKIE];

/** How long an answered connection may still send before it is closed; closing at once can lose the answer. */
const LINGER_MS = 5000;

const TOO_LARGE_PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Too much to read</title>
<h1>Too much to read</h1>
<p>Your browser sent more with this request than neod reads, usually because apps on neighbouring addresses have set many cookies.</p>
<p>neod's own cookies for this address are removed. If this page comes back, remove the cookies of this domain in your browser, then open the page again.</p>
</html>
`;

type ParseError = Error & {
	code?: string;
	bytesParsed?: number;
	/** A `Buffer`, whatever Fastify's own type of the error says. */
	rawPacket?: unknown;
};

/**
 * Whether the headers, not the address, grew too long: the cookie separator `; ` cannot be part of an address. Any site can
 * link to a very long one, and that must not sign the owner out.
 */
const inHeaders = ({ rawPacket, bytesParsed }: ParseError) =>
	Buffer.isBuffer(rawPacket) &&
	rawPacket.subarray(0, bytesParsed ?? rawPacket.length).includes("; ");

const expire = (cookie: string) =>
	`${cookie}=; Max-Age=0; Path=/; HttpOnly${cookie.startsWith("__Host-") ? "; Secure" : ""}`;

function answer(status: number, headers: string[], body: string): string {
	return [
		`HTTP/1.1 ${status} ${STATUS_CODES[status]}`,
		...headers,
		`Content-Length: ${Buffer.byteLength(body)}`,
		"Connection: close",
		"",
		body,
	].join("\r\n");
}

/**
 * The server options of a host that browsers talk to: the larger limit, and past it a page that removes `ownCookies`.
 * What Node refuses for another reason is answered as Fastify would.
 */
export function headerLimit(ownCookies: readonly string[]) {
	return {
		http: { maxHeaderSize: MAX_HEADER_BYTES },
		clientErrorHandler(error: ParseError, socket: Socket): void {
			// Node reports again for whatever still arrives after the answer.
			if (socket.writableEnded) return;
			if (error.code === "ECONNRESET" || socket.destroyed) return;
			if (!socket.writable || socket.bytesWritten > 0) {
				socket.destroy(error);
				return;
			}
			if (error.code !== "HPE_HEADER_OVERFLOW") {
				const status = error.code === "ERR_HTTP_REQUEST_TIMEOUT" ? 408 : 400;
				socket.end(answer(status, [], ""));
			} else {
				const cookies = inHeaders(error) ? ownCookies : [];
				socket.end(
					answer(
						431,
						[
							"Content-Type: text/html; charset=utf-8",
							"Content-Security-Policy: default-src 'none'; frame-ancestors 'none'",
							"Referrer-Policy: no-referrer",
							"X-Content-Type-Options: nosniff",
							"Cache-Control: no-store",
							...cookies.map((cookie) => `Set-Cookie: ${expire(cookie)}`),
						],
						TOO_LARGE_PAGE,
					),
				);
			}
			setTimeout(() => socket.destroy(), LINGER_MS).unref();
		},
	};
}
