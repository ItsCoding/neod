import { createHash } from "node:crypto";
import { newToken, TOKEN } from "./pending.js";

// Codes of a sign-in: 32 random bytes, good once and for 60 seconds, kept as their hash in memory. What a code is bound to
// (the pending sign-in, the address, the panel's session, the network) is stored with it, and whoever redeems it compares.
// They are redeemed by a function call inside neod, never over a socket.

export const CODE_TTL_MS = 60_000;
const MAX_CODES = 500;

export class Codes<T> {
	private readonly codes = new Map<string, { expiresAt: number; value: T }>();

	constructor(private readonly clock: () => number) {}

	issue(value: T): string {
		const now = this.clock();
		for (const [key, entry] of this.codes)
			if (now > entry.expiresAt) this.codes.delete(key);
		if (this.codes.size >= MAX_CODES) {
			const [oldest] = this.codes.keys();
			if (oldest !== undefined) this.codes.delete(oldest);
		}
		const code = newToken();
		this.codes.set(hash(code), { expiresAt: now + CODE_TTL_MS, value });
		return code;
	}

	/** What the code stands for, and the code is used up; null for an unknown, used or old one. */
	redeem(code: string): T | null {
		if (!TOKEN.test(code)) return null;
		const key = hash(code);
		const entry = this.codes.get(key);
		if (!entry) return null;
		this.codes.delete(key);
		return this.clock() > entry.expiresAt ? null : entry.value;
	}
}

const hash = (code: string) => createHash("sha256").update(code).digest("hex");
