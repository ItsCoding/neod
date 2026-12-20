import { randomBytes } from "node:crypto";
import { DOWNLOAD_TTL_MS, NeoError } from "@neo/shared";

// The one-time links of downloads from a backup (spec section 8 item 19). A token is 32 random bytes (64 hex characters), works once,
// lasts 60 seconds and belongs to the session that asked for it: another session (or none) gets nothing and does not use it up.
// Tokens live in memory only; a restart of neo ends them.

export interface DownloadGrant {
	itemId: string;
	/** The id the owner picked in the sheet; the snapshot is looked up again from the item's own points when the link is used. */
	pointId: string;
	paths: string[];
}

interface Held {
	session: string;
	grant: DownloadGrant;
	expires: number;
}

const MAX_HELD = 32;

export class DownloadTokens {
	readonly #held = new Map<string, Held>();
	readonly #clock: () => number;
	readonly #ttl: number;

	constructor(options: { clock?: () => number; ttlMs?: number } = {}) {
		this.#clock = options.clock ?? Date.now;
		this.#ttl = options.ttlMs ?? DOWNLOAD_TTL_MS;
	}

	#purge(): void {
		const now = this.#clock();
		for (const [token, held] of this.#held)
			if (held.expires <= now) this.#held.delete(token);
	}

	/** A new token for `session`; `expiresAt` is when it ends. */
	issue(
		session: string,
		grant: DownloadGrant,
	): { token: string; expiresAt: number } {
		this.#purge();
		if (this.#held.size >= MAX_HELD)
			throw new NeoError(
				"UNAVAILABLE",
				"Too many downloads are being prepared; try again in a moment",
			);
		const token = randomBytes(32).toString("hex");
		const expiresAt = this.#clock() + this.#ttl;
		this.#held.set(token, {
			session,
			grant: { ...grant, paths: [...grant.paths] },
			expires: expiresAt,
		});
		return { token, expiresAt };
	}

	/** What the token grants, once. A token of another session, an expired one, a used one and an unknown one give nothing. */
	redeem(session: string, token: string): DownloadGrant | undefined {
		this.#purge();
		const held = this.#held.get(token);
		if (!held || held.session !== session) return undefined;
		this.#held.delete(token);
		return held.grant;
	}

	get size(): number {
		this.#purge();
		return this.#held.size;
	}
}
