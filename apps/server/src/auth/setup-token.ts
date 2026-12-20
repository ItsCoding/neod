import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

export const SETUP_TOKEN_MS = 30 * 60 * 1000;
const KEY = "setup_token";

interface Stored {
	hash: string;
	expiresAt: number;
}

const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex");

/** Creates the one-time setup token (replacing any earlier one). Only its hash is stored; print the token once. */
export function issueSetupToken(db: Db, now: number): string {
	const token = randomBytes(24).toString("base64url");
	const value: Stored = {
		hash: sha256(token),
		expiresAt: now + SETUP_TOKEN_MS,
	};
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
	return token;
}

/** True when the token is the current one and not expired; with `consume` it is also spent (use inside a transaction). */
export function checkSetupToken(
	db: Db,
	token: string,
	now: number,
	consume: boolean,
): boolean {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	if (!row) return false;
	const stored = row.value as Stored;
	const a = Buffer.from(sha256(token), "hex");
	const b = Buffer.from(stored.hash, "hex");
	if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
	if (now >= stored.expiresAt) return false;
	if (consume) db.delete(setting).where(eq(setting.key, KEY)).run();
	return true;
}
