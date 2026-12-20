import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "./db/open.js";
import { setting } from "./db/schema.js";

/**
 * Exact-origin check: only an Origin that equals an allow-listed origin character for
 * character is trusted. No same-site or same-parent-domain matching, and a missing,
 * repeated or malformed header fails closed.
 */
export function isAllowedOrigin(
	origins: readonly string[],
	origin: string | string[] | undefined,
): boolean {
	return typeof origin === "string" && origins.includes(origin);
}

export interface Csrf {
	/** The token for a session. The page keeps it in memory and sends it as `x-neo-csrf` on every mutation. */
	token(sessionId: string): string;
	valid(sessionId: string, header: string | undefined): boolean;
}

const KEY = "csrf_secret";

/**
 * CSRF token = HMAC-SHA256(server secret, session id), hex. It is a pure function of the
 * session, so the server stores nothing per session and a token dies with its session.
 * The cookie is HttpOnly, so a foreign page can neither read nor guess the token; the
 * Origin allow-list is the first line and this header the second. The secret is random,
 * created once and kept in the `setting` table, so tokens survive a restart.
 */
export function createCsrf(db: Db, now: number): Csrf {
	db.insert(setting)
		.values({
			key: KEY,
			value: randomBytes(32).toString("hex"),
			updatedAt: now,
		})
		.onConflictDoNothing()
		.run();
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const secret = Buffer.from(row?.value as string, "hex");
	const token = (sessionId: string) =>
		createHmac("sha256", secret).update(sessionId).digest("hex");
	return {
		token,
		valid(sessionId, header) {
			if (typeof header !== "string") return false;
			const a = Buffer.from(header);
			const b = Buffer.from(token(sessionId));
			return a.length === b.length && timingSafeEqual(a, b);
		},
	};
}
