import {
	type DehydratedState,
	dehydrate,
	hydrate,
	type Query,
	type QueryClient,
} from "@tanstack/react-query";
import { meQueryKey } from "@/lib/session";
import { forgetCopy } from "./copied-pictures";

/**
 * Read-mostly queries survive a reload (design rule 4). A query opts in with `meta: { persist: true }`; its data is kept in
 * `sessionStorage` under a key that holds the signed-in session, so one person's cache never paints for another.
 * The restored data is revalidated like any stale data.
 *
 * The server does not expose a user id (`auth.me` answers the session's CSRF token only), so the identity is a short
 * fingerprint of that token: a new sign-in is a new identity and starts with an empty cache.
 */

const KEY_PREFIX = "neo-query-cache:v1:";
/** Names the identity the stored cache belongs to; read before `auth.me` has answered. */
const IDENTITY_KEY = "neo-query-cache:identity";
/** One entry (a single query) over this size is not stored: a big list would crowd out the shell queries. */
export const PERSIST_MAX_ENTRY_CHARS = 200_000;
export const PERSIST_THROTTLE_MS = 1_000;

declare module "@tanstack/react-query" {
	interface Register {
		/** `once`: the query makes something when it runs, so nothing reads it again on its own (`access/refresh.ts`). */
		queryMeta: { persist?: boolean; once?: boolean };
	}
}

/** A short, stable, non-secret name for a session (the CSRF token itself is never stored). */
export function sessionFingerprint(csrfToken: string) {
	let a = 0xdeadbeef;
	let b = 0x41c6ce57;
	for (let i = 0; i < csrfToken.length; i++) {
		const code = csrfToken.charCodeAt(i);
		a = Math.imul(a ^ code, 2654435761);
		b = Math.imul(b ^ code, 1597334677);
	}
	a =
		Math.imul(a ^ (a >>> 16), 2246822507) ^
		Math.imul(b ^ (b >>> 13), 3266489909);
	b =
		Math.imul(b ^ (b >>> 16), 2246822507) ^
		Math.imul(a ^ (a >>> 13), 3266489909);
	return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** A query that was invalidated and has not been read again still holds the data of the session before; it is stored once its read lands. */
const shouldPersist = (query: Query) =>
	query.meta?.persist === true &&
	query.state.status === "success" &&
	!query.state.isInvalidated;

function isMeKey(query: Query) {
	return (
		query.queryKey.length === meQueryKey.length &&
		meQueryKey.every((part, i) => query.queryKey[i] === part)
	);
}

/** What `auth.me` answered, as an identity: null when signed out, undefined while it is unknown or failed. */
function identityOf(query: Query): string | null | undefined {
	if (query.state.status !== "success") return undefined;
	const data = query.state.data as { csrfToken?: string } | null | undefined;
	if (!data) return null;
	return data.csrfToken ? sessionFingerprint(data.csrfToken) : undefined;
}

type Options = {
	storage?: Storage;
	throttleMs?: number;
};

/**
 * Keeps the persisted queries in `sessionStorage` and puts them back after a reload. Returns the function that stops it. Nothing
 * throws: a full or blocked storage just means no persistence.
 *
 * The restore waits for `auth.me`: it is one small call, and until it has answered the page does not know whose session this is
 * (nor has it the CSRF token its first changes need, nor whether the session still exists). Once it says the session is the one
 * the cache was stored for, the cached queries are put back at once, so the shell and the start app paint without the chain
 * `features` -> `access.mine` -> preferences -> app queries that follows. A different or ended session gets nothing.
 */
export function persistQueries(
	client: QueryClient,
	{
		storage = globalThis.sessionStorage,
		throttleMs = PERSIST_THROTTLE_MS,
	}: Options = {},
) {
	const safe = <T>(fn: () => T): T | undefined => {
		try {
			return fn();
		} catch {
			return undefined;
		}
	};
	/** Whose cache the storage holds (read before `auth.me` has answered). */
	let stored: string | null = safe(() => storage.getItem(IDENTITY_KEY)) ?? null;
	/** The session that is signed in now; null until `auth.me` has answered. Only then is anything written. */
	let identity: string | null = null;
	let restoredOnce = false;
	/** `auth.me` said "signed out" in this page: the next session must not inherit the cached queries of the one that ended. */
	let signedOutHere = false;
	/** Restored queries nobody has refreshed yet, with the time of their data. */
	const restored = new Map<string, number>();

	const dropStored = (who: string | null) => {
		if (who) safe(() => storage.removeItem(KEY_PREFIX + who));
	};

	const restore = (who: string) => {
		restoredOnce = true;
		const raw = safe(() => storage.getItem(KEY_PREFIX + who));
		const state = raw
			? safe(() => JSON.parse(raw) as DehydratedState)
			: undefined;
		if (!state || !Array.isArray(state.queries)) {
			dropStored(who);
			return;
		}
		safe(() => hydrate(client, state));
		for (const q of state.queries)
			restored.set(q.queryHash, q.state.dataUpdatedAt);
	};

	const cache = client.getQueryCache();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let dirty = false;

	const save = () => {
		timer = undefined;
		if (!identity || !dirty) return;
		dirty = false;
		const state = dehydrate(client, {
			shouldDehydrateQuery: shouldPersist,
			shouldDehydrateMutation: () => false,
		});
		const queries = state.queries.flatMap((q) => {
			const text = safe(() => JSON.stringify(q));
			return text && text.length <= PERSIST_MAX_ENTRY_CHARS ? [q] : [];
		});
		safe(() =>
			storage.setItem(
				KEY_PREFIX + identity,
				JSON.stringify({ mutations: [], queries }),
			),
		);
	};
	const schedule = () => {
		dirty = true;
		if (identity && timer === undefined) timer = setTimeout(save, throttleMs);
	};
	const flush = () => {
		if (timer !== undefined) clearTimeout(timer);
		save();
	};

	/** `auth.me` answered: `next` is the signed-in session, or null for none. */
	const setIdentity = (next: string | null) => {
		if (next === identity && (next !== null || stored === null)) return;
		// Signed out, or another session: what was copied with pictures belonged to the one before.
		if (next === null || (identity !== null && identity !== next)) forgetCopy();
		if (next === null) {
			// Signed out: nothing of this person stays in the browser.
			dropStored(stored);
			dropStored(identity);
			safe(() => storage.removeItem(IDENTITY_KEY));
			stored = null;
			identity = null;
			signedOutHere = true;
			return;
		}
		// A session after another one in this page (a sign-out and sign-in, or a replaced session): what the shell queries hold
		// is the previous session's. Idle ones go (the next mount fetches them), the ones on screen are fetched again now.
		if (signedOutHere || (identity !== null && identity !== next)) {
			signedOutHere = false;
			restored.clear();
			client.removeQueries({
				predicate: (q) =>
					q.meta?.persist === true && q.getObserversCount() === 0,
			});
			void client.invalidateQueries({
				predicate: (q) => q.meta?.persist === true,
			});
		}
		// Another session than the stored one: its cache is not this person's.
		if (stored !== null && stored !== next) dropStored(stored);
		if (identity !== null && identity !== next) dropStored(identity);
		if (stored === next && !restoredOnce) restore(next);
		restoredOnce = true;
		stored = next;
		identity = next;
		safe(() => storage.setItem(IDENTITY_KEY, next));
		schedule();
	};

	const unsubscribe = cache.subscribe((event) => {
		const { query } = event;
		if (isMeKey(query)) {
			const next = identityOf(query);
			if (next !== undefined) setIdentity(next);
			return;
		}
		if (event.type === "removed") {
			restored.delete(query.queryHash);
			if (query.meta?.persist) schedule();
			return;
		}
		if (query.meta?.persist) {
			const at = restored.get(query.queryHash);
			if (at !== undefined && query.state.dataUpdatedAt > at)
				restored.delete(query.queryHash);
			schedule();
		}
	});
	const onHide = () => {
		if (document.visibilityState === "hidden") flush();
	};
	document.addEventListener("visibilitychange", onHide);
	window.addEventListener("pagehide", flush);

	return {
		/** Restored data nobody has refreshed yet: such a query is fetched on its first mount even where `refetchOnMount` is off. */
		isUnrevalidated: (query: Query) => {
			const at = restored.get(query.queryHash);
			return at !== undefined && query.state.dataUpdatedAt <= at;
		},
		flush,
		stop() {
			unsubscribe();
			document.removeEventListener("visibilitychange", onHide);
			window.removeEventListener("pagehide", flush);
			if (timer !== undefined) clearTimeout(timer);
		},
	};
}
