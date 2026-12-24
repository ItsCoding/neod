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

/** A `Cookie` line this long is what filled the headers; a browser with neod's cookies alone sends a fraction of it. */
const LARGE_COOKIES = 16 * 1024;
/** Of a long `Cookie` line that came in pieces, what a piece must still hold of it to count. */
const LARGE_REST = 1024;

/**
 * Whether the cookies, not the address or another header, grew too long: any site can link to a very long address, and
 * that must not sign the owner out. Node hands over only the piece it was reading when it gave up, so two things count: a
 * long `Cookie` line that starts in it before that point, or a piece that begins inside a long header line with cookie
 * pairs in it. A piece that shows neither removes nothing.
 */
function cookiesTooLarge({ rawPacket, bytesParsed }: ParseError): boolean {
	if (!Buffer.isBuffer(rawPacket)) return false;
	const piece = rawPacket.toString("latin1");
	const stopped = bytesParsed ?? piece.length;
	let at = 0;
	for (const line of piece.split("\r\n")) {
		if (at > stopped) break;
		if (at > 0) {
			if (line.length > LARGE_COOKIES && /^cookie:/i.test(line)) return true;
		} else if (
			line.length > LARGE_REST &&
			// neither the request line, which names the version, nor the start of a header: the middle of one
			!/ HTTP\/|^[A-Za-z0-9-]+:/.test(line) &&
			/; [^\s;=]+=/.test(line)
		)
			return true;
		at += line.length + 2;
	}
	return false;
}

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
				const cookies = cookiesTooLarge(error) ? ownCookies : [];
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
