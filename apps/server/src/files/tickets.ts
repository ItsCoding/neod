import { randomBytes } from "node:crypto";
import { NeoError } from "@neo/shared";

interface Held<T> {
	session: string;
	value: T;
	expires: number;
}

/**
 * A download that needs more than a link can carry (a list of names, a volume file that asks for a fresh login) is prepared by
 * a tRPC call that passes the gate and hands back a ticket; the browser then opens `GET ...?ticket=`. A ticket is 128 random
 * bits, belongs to the session that asked for it, works once, and is gone after a minute. The server keeps few of them.
 */
export class Tickets<T> {
	readonly #held = new Map<string, Held<T>>();
	readonly #ttlMs: number;
	readonly #max: number;
	readonly #clock: () => number;

	constructor(
		options: { ttlMs?: number; max?: number; clock?: () => number } = {},
	) {
		this.#ttlMs = options.ttlMs ?? 60_000;
		this.#max = options.max ?? 32;
		this.#clock = options.clock ?? Date.now;
	}

	#purge(): void {
		const now = this.#clock();
		for (const [ticket, held] of this.#held) {
			if (held.expires <= now) this.#held.delete(ticket);
		}
	}

	issue(session: string, value: T): string {
		this.#purge();
		if (this.#held.size >= this.#max) {
			throw new NeoError(
				"UNAVAILABLE",
				"Too many downloads are being prepared; try again in a moment",
			);
		}
		const ticket = randomBytes(16).toString("base64url");
		this.#held.set(ticket, {
			session,
			value,
			expires: this.#clock() + this.#ttlMs,
		});
		return ticket;
	}

	/** The value of a ticket, once: a ticket of another session, an expired one and a used one give nothing. */
	take(session: string, ticket: string): T | undefined {
		this.#purge();
		const held = this.#held.get(ticket);
		if (!held || held.session !== session) return undefined;
		this.#held.delete(ticket);
		return held.value;
	}

	get size(): number {
		this.#purge();
		return this.#held.size;
	}
}
