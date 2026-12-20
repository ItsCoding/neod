import { randomBytes } from "node:crypto";
import type { ConsoleTicket } from "@neo/shared";

const TTL_MS = 30_000;
const MAX_OPEN_PER_SESSION = 16;

interface Entry {
	sessionId: string;
	machine: string;
	expiresAt: number;
}

/**
 * One-time tickets for the console WebSocket. A browser cannot set headers on a WebSocket, so the page asks for a
 * ticket first (a tRPC call that obeys the transport rule and needs a signed-in session) and puts it in the URL. A ticket is
 * 32 random bytes, valid for 30 s, usable once, and bound to the session that asked and the machine it was asked for.
 */
export class ConsoleTickets {
	private readonly open = new Map<string, Entry>();
	private readonly clock: () => number;
	private readonly ttlMs: number;

	constructor(opts: { clock: () => number; ttlMs?: number }) {
		this.clock = opts.clock;
		this.ttlMs = opts.ttlMs ?? TTL_MS;
	}

	issue(sessionId: string, machine: string): ConsoleTicket {
		const now = this.clock();
		this.sweep(now);
		// At most 16 open per session: the oldest goes (a Map keeps insertion order).
		const mine = [...this.open].filter(([, e]) => e.sessionId === sessionId);
		const excess = Math.max(0, mine.length - MAX_OPEN_PER_SESSION + 1);
		for (const [ticket] of mine.slice(0, excess)) this.open.delete(ticket);
		const ticket = randomBytes(32).toString("base64url");
		const expiresAt = now + this.ttlMs;
		this.open.set(ticket, { sessionId, machine, expiresAt });
		return {
			ticket,
			expiresAt,
			url: `/ws/console/${encodeURIComponent(machine)}?ticket=${ticket}`,
		};
	}

	/**
	 * True once, for the session and machine the ticket was issued for and before it expires. Any attempt on a ticket
	 * uses it up, so a ticket that was tried for the wrong session or machine is dead.
	 */
	consume(ticket: string, sessionId: string, machine: string): boolean {
		const entry = this.open.get(ticket);
		if (!entry) return false;
		this.open.delete(ticket);
		return (
			entry.sessionId === sessionId &&
			entry.machine === machine &&
			this.clock() <= entry.expiresAt
		);
	}

	/** Open tickets of a session (for tests). */
	count(sessionId: string): number {
		return [...this.open.values()].filter((e) => e.sessionId === sessionId)
			.length;
	}

	private sweep(now: number): void {
		for (const [ticket, entry] of this.open)
			if (now > entry.expiresAt) this.open.delete(ticket);
	}
}
