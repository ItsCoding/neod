/**
 * The way a session was made. One made over plain http from another machine has its cookie sent without protection, so it
 * lasts twelve hours at most and ends when the panel moves to https (the gateway lock).
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { session, sessionTransport } from "../db/schema.js";
import { isLoopback } from "../terminal/transport.js";
import { writeAudit } from "./audit.js";

export const PLAIN_HTTP_MAX_MS = 12 * 3_600_000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Whether a sign-in from `ip` on the page at `origin` came over plain http from another machine. Not over https, and not on
 * a loopback page from a loopback address (this machine, or `ssh -L`); anything unreadable counts as plain.
 */
export function overPlainHttp(origin: string | undefined, ip: string): boolean {
	let url: URL;
	try {
		url = new URL(origin ?? "");
	} catch {
		return true;
	}
	if (url.protocol === "https:") return false;
	return !(LOOPBACK_HOSTS.has(url.hostname) && isLoopback(ip));
}

/** What the cookie and the address alone say, for a caller without the page's address. */
export const plainByCookie = (secure: boolean, ip: string): boolean =>
	!secure && !isLoopback(ip);

export function markPlainHttp(db: Db, sessionId: string): void {
	db.insert(sessionTransport).values({ sessionId }).run();
}

export function madeOverPlainHttp(db: Db, sessionId: string): boolean {
	return (
		db
			.select()
			.from(sessionTransport)
			.where(eq(sessionTransport.sessionId, sessionId))
			.get() !== undefined
	);
}

/** Ends every live session made over plain http: the gateway lock calls it, so that an unlock brings none of them back. */
export function endPlainHttpSessions(db: Db, now: number): void {
	const ended = db
		.update(session)
		.set({ revokedAt: now, endedBy: "signin-off" })
		.where(
			and(
				isNull(session.revokedAt),
				inArray(
					session.id,
					db.select({ id: sessionTransport.sessionId }).from(sessionTransport),
				),
			),
		)
		.run().changes;
	if (ended > 0)
		writeAudit(db, now, {
			action: "session.ended plain-http",
			detail: { count: ended },
		});
}
