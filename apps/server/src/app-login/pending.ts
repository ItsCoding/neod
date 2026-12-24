import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// A sign-in that is under way, kept in memory: an id (it goes into addresses) and a secret (it goes into a `__Host-` cookie
// of the browser that asked, and nowhere else). Whatever comes back for an id counts only with the secret, so a link that
// somebody else made is of no use in another browser. A restart forgets everything here: the sign-in starts again.

export const PENDING_TTL_MS = 10 * 60 * 1000;
export const PENDING_PER_APP = 20;
export const PENDING_PER_SENDER = 5;
export const PENDING_TOTAL = 500;

/** The ids and secrets: 32 random bytes, base64url. */
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const newToken = () => randomBytes(32).toString("base64url");

const digest = (value: string) => createHash("sha256").update(value).digest();

interface Entry<T> {
	/** What the limit per app counts: the app's host. */
	app: string;
	/** The address that asked. */
	sender: string;
	secret: Buffer;
	expiresAt: number;
	value: T;
}

export class Pending<T> {
	private readonly entries = new Map<string, Entry<T>>();

	constructor(private readonly clock: () => number) {}

	/**
	 * A new sign-in for `app`, asked for from `sender`. One sender holds few, its own oldest going first, so that it does
	 * not push out what others are in the middle of. When an app or everything is full, the sender's own go before the
	 * oldest of anybody.
	 */
	create(
		app: string,
		value: T,
		sender: string,
	): { id: string; secret: string } {
		this.sweep();
		this.trim(
			([, e]) => e.app === app && e.sender === sender,
			PENDING_PER_SENDER,
			sender,
		);
		this.trim(([, e]) => e.app === app, PENDING_PER_APP, sender);
		this.trim(() => true, PENDING_TOTAL, sender);
		const id = newToken();
		const secret = newToken();
		this.entries.set(id, {
			app,
			sender,
			secret: digest(secret),
			expiresAt: this.clock() + PENDING_TTL_MS,
			value,
		});
		return { id, secret };
	}

	/** Makes room for one more among the entries `counted`, of which `most` may be. */
	private trim(
		counted: (entry: [string, Entry<T>]) => boolean,
		most: number,
		sender: string,
	): void {
		const found = [...this.entries].filter(counted);
		const own = found.filter(([, e]) => e.sender === sender);
		const others = found.filter(([, e]) => e.sender !== sender);
		for (const [id] of [...own, ...others].slice(
			0,
			Math.max(0, found.length - most + 1),
		))
			this.entries.delete(id);
	}

	get(id: string): T | null {
		const entry = this.entries.get(id);
		if (!entry) return null;
		if (this.clock() >= entry.expiresAt) {
			this.entries.delete(id);
			return null;
		}
		return entry.value;
	}

	/** Whether `secret` is the one of this sign-in: the browser is the one that asked. */
	heldBy(id: string, secret: string | null): boolean {
		const entry = this.entries.get(id);
		if (!entry || secret === null) return false;
		return timingSafeEqual(entry.secret, digest(secret));
	}

	delete(id: string): void {
		this.entries.delete(id);
	}

	size(): number {
		return this.entries.size;
	}

	private sweep(): void {
		const now = this.clock();
		for (const [id, e] of this.entries)
			if (now >= e.expiresAt) this.entries.delete(id);
	}
}

/** The name of the cookie that holds one sign-in's secret: one per sign-in, so that two tabs do not disturb each other. */
export const pendingCookie = (prefix: string, id: string) =>
	`${prefix}_${id.slice(0, 16)}`;
