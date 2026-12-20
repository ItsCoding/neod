import { parseSlash } from "./commands.js";
import { matchDelivery } from "./pane.js";
import type { ViewEvent } from "./types.js";

// Did the text that was typed into the pane reach Claude? The open view's follower reads the transcript; a watch looks at the events
// that arrive after it was added. "Delivered" is the user message with the same text (or the command's local-command); Claude
// Code's own `enqueue` keeps the watch pending. A watch that is not confirmed within 15 s ends "unconfirmed" and is never typed
// again: a second send is worse than an unconfirmed one. Nothing in this file sends anything.

export const DELIVERY = { unconfirmedMs: 15_000, maxWatches: 16 } as const;

export type DeliveryOutcome = "delivered" | "unconfirmed";
export interface DeliveryUpdate {
	sendId: string;
	outcome: DeliveryOutcome;
}

interface Watch {
	sendId: string;
	text: string;
	sessionId: string;
	addedAt: number;
	/** Only the kinds `matchDelivery` reads, since the watch was added. */
	events: ViewEvent[];
}

const RELEVANT: readonly ViewEvent["kind"][] = [
	"user-message",
	"local-command",
	"queue",
];

export class DeliveryWatcher {
	readonly #now: () => number;
	readonly #limits: typeof DELIVERY;
	readonly #watches: Watch[] = [];

	constructor(now: () => number, limits: Partial<typeof DELIVERY> = {}) {
		this.#now = now;
		this.#limits = { ...DELIVERY, ...limits };
	}

	get size(): number {
		return this.#watches.length;
	}

	/** Past `maxWatches` the oldest watch ends unconfirmed (returned). */
	add(watch: {
		sendId: string;
		text: string;
		sessionId: string;
	}): DeliveryUpdate[] {
		const out: DeliveryUpdate[] = [];
		while (this.#watches.length >= this.#limits.maxWatches) {
			const oldest = this.#watches.shift() as Watch;
			out.push({ sendId: oldest.sendId, outcome: "unconfirmed" });
		}
		this.#watches.push({ ...watch, addedAt: this.#now(), events: [] });
		return out;
	}

	/** Events appended to a session's transcript. */
	events(sessionId: string, events: readonly ViewEvent[]): DeliveryUpdate[] {
		const relevant = events.filter((e) => RELEVANT.includes(e.kind));
		if (relevant.length === 0) return [];
		const out: DeliveryUpdate[] = [];
		for (const watch of [...this.#watches]) {
			if (watch.sessionId !== sessionId) continue;
			watch.events.push(...relevant);
			if (matchDelivery(watch.text, watch.events) === "delivered") {
				this.#drop(watch);
				out.push({ sendId: watch.sendId, outcome: "delivered" });
			}
		}
		return out;
	}

	/**
	 * The followed Claude session changed. `/clear` makes a new session id and file, so the old transcript never shows it: the
	 * switch is its confirmation. Anything else that waited for the old session can no longer be seen.
	 */
	switched(from: string, _to: string): DeliveryUpdate[] {
		const out: DeliveryUpdate[] = [];
		for (const watch of [...this.#watches]) {
			if (watch.sessionId !== from) continue;
			this.#drop(watch);
			out.push({
				sendId: watch.sendId,
				outcome:
					parseSlash(watch.text)?.name === "clear"
						? "delivered"
						: "unconfirmed",
			});
		}
		return out;
	}

	/** Watches past `unconfirmedMs` end unconfirmed. */
	tick(): DeliveryUpdate[] {
		const now = this.#now();
		const out: DeliveryUpdate[] = [];
		for (const watch of [...this.#watches]) {
			if (now - watch.addedAt < this.#limits.unconfirmedMs) continue;
			this.#drop(watch);
			out.push({ sendId: watch.sendId, outcome: "unconfirmed" });
		}
		return out;
	}

	/** The send did not happen after all: the watch goes without an update. */
	cancel(sendId: string): void {
		const watch = this.#watches.find((w) => w.sendId === sendId);
		if (watch) this.#drop(watch);
	}

	/** Every watch ends unconfirmed (the view closed). */
	clear(): DeliveryUpdate[] {
		return this.#watches
			.splice(0)
			.map((w) => ({ sendId: w.sendId, outcome: "unconfirmed" as const }));
	}

	#drop(watch: Watch): void {
		const index = this.#watches.indexOf(watch);
		if (index >= 0) this.#watches.splice(index, 1);
	}
}
