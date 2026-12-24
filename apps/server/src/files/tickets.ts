import { randomBytes } from "node:crypto";
import { NeoError } from "@neo/shared";

interface Held<T> {
	session: string;
	value: T;
	expires: number;
}

/**
 * A download that needs more than a link can carry (a list of names, a volume file) is prepared by a tRPC call that passes
 * the gate and hands back a ticket; the browser then opens `GET ...?ticket=`. A ticket is 128 random bits and belongs to
 * the session that asked for it. The server keeps few of them. A download's works once (`take`) and is gone after a minute;
 * a player's is used again and again (`peek`) until its time is up.
 */
export class Tickets<T> {
	readonly #held = new Map<string, Held<T>>();
	readonly #ttlMs: number;
	readonly #max: number;
	readonly #clock: () => number;
	readonly #dropOldest: boolean;

	constructor(
		options: {
			ttlMs?: number;
			max?: number;
			clock?: () => number;
			/** When full, the oldest ticket goes; without it a new one is refused. For tickets that live for hours. */
			dropOldest?: boolean;
		} = {},
	) {
		this.#ttlMs = options.ttlMs ?? 60_000;
		this.#max = options.max ?? 32;
		this.#clock = options.clock ?? Date.now;
		this.#dropOldest = options.dropOldest ?? false;
	}

	#purge(): void {
		const now = this.#clock();
		for (const [ticket, held] of this.#held) {
			if (held.expires <= now) this.#held.delete(ticket);
		}
	}

	issue(session: string, value: T): string {
		this.#purge();
		if (this.#dropOldest && this.#held.size >= this.#max) {
			// a Map keeps the order of insertion
			const oldest = this.#held.keys().next().value;
			if (oldest !== undefined) this.#held.delete(oldest);
		}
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

	/** The value of a ticket that stays: the same session only, until it expires. */
	peek(session: string, ticket: string): T | undefined {
		this.#purge();
		const held = this.#held.get(ticket);
		return held && held.session === session ? held.value : undefined;
	}

	get size(): number {
		this.#purge();
		return this.#held.size;
	}
}
