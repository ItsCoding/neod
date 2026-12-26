import { useCallback, useState } from "react";

export type Following<T> = {
	value: T;
	set: (update: T | ((previous: T) => T)) => void;
	/** The server holds something new since the owner began to type here. */
	meanwhile: boolean;
	/** Gives up what was typed for what the server holds. */
	load: () => void;
	/**
	 * A save of `sent` went through (call it before the values are read again): it is no longer something typed and not sent.
	 * `kept` is the way neod writes it, where that is known.
	 */
	saved: (sent: T, kept?: T) => void;
};

type Held<T> = {
	/** What the server held when it was last looked at. */
	seen: T;
	/** What typing is measured against. */
	base: T;
	value: T;
	/** The names of the fields that were typed in and changed on the server too; "" for a value that is not an object. */
	over: string[];
};

const same = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);

const isFields = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/** Field by field: one that was typed in stays, every other one takes what the server holds now. */
function merge<T>(base: T, value: T, server: T): T {
	if (!isFields(base) || !isFields(value) || !isFields(server))
		return same(value, base) ? server : value;
	const next: Record<string, unknown> = {};
	for (const key of Object.keys({ ...server, ...value }))
		next[key] = same(value[key], base[key]) ? server[key] : value[key];
	return next as T;
}

/** The typed fields that the server has another value of than typing began with. */
function overtaken<T>(base: T, value: T, server: T): string[] {
	if (!isFields(base) || !isFields(value) || !isFields(server))
		return same(value, base) || same(server, base) ? [] : [""];
	return Object.keys(value).filter(
		(key) => !same(value[key], base[key]) && !same(server[key], base[key]),
	);
}

const fieldOf = (of: unknown, key: string) => (isFields(of) ? of[key] : of);

function follow<T>(held: Held<T>, server: T): Held<T> {
	return {
		seen: server,
		base: server,
		value: merge(held.base, held.value, server),
		over: [
			...new Set([...held.over, ...overtaken(held.base, held.value, server)]),
		],
	};
}

/**
 * Of a record of typed fields (`typed[name] ?? stored[name]`), those typed since `sent` was sent to be saved. The others are
 * saved now: the form shows what the server holds for them.
 */
export function typedSince<T extends object>(typed: T, sent: T): T {
	return Object.fromEntries(
		Object.entries(typed).filter(
			([key, value]) => !same(value, (sent as Record<string, unknown>)[key]),
		),
	) as T;
}

type Watch = {
	/** What the server held when typing began; after a save here, what neod keeps of it. */
	from?: string;
	/** What it held when it was last looked at. */
	seen?: string;
	/** What was read before the last save here, until something else is read. */
	stale?: string;
};

/** The same text for the same value, in whatever order the keys of a record come. */
const written = (of: unknown) =>
	JSON.stringify(of, (_, at) =>
		isFields(at) ? Object.fromEntries(Object.entries(at).sort()) : at,
	);

function watch(held: Watch, now: string | undefined, typed: boolean): Watch {
	const from = typed ? (held.from ?? now) : undefined;
	const stale = typed && now === held.stale ? held.stale : undefined;
	return from === held.from && stale === held.stale && now === held.seen
		? held
		: { from, stale, seen: now };
}

/**
 * For a form that keeps its typed values beside the server's (`typed ?? stored`): `movedOn` is true when the server holds
 * something else than it did when the typing began. `server` must be plain data, and only what the form shows. Call `saved`
 * when a save went through, with what neod keeps of it in the shape of `server`, so that it does not count against what was
 * typed while the save ran.
 */
export function useMovedOn(
	server: unknown,
	typed: boolean,
): { movedOn: boolean; saved: (kept: unknown) => void } {
	const now = written(server);
	const [held, setHeld] = useState<Watch>({});
	const next = watch(held, now, typed);
	if (next !== held) setHeld(next);
	const saved = useCallback(
		(kept: unknown) =>
			setHeld((h) => {
				if (h.from === undefined) return h;
				const from = written(kept);
				// the save may still be to be read
				return { ...h, from, stale: h.seen === from ? undefined : h.seen };
			}),
		[],
	);
	return {
		movedOn:
			typed &&
			next.from !== undefined &&
			next.from !== now &&
			next.stale !== now,
		saved,
	};
}

/**
 * The values of a form that starts from what the server holds, read again whenever it likes. Nothing typed: the form follows.
 * Something typed: it stays, and `meanwhile` says that the server holds something new. `server` must be plain data.
 */
export function useFollowing<T>(server: T): Following<T> {
	const [held, setHeld] = useState<Held<T>>(() => ({
		seen: server,
		base: server,
		value: server,
		over: [],
	}));
	let now = held;
	// (state that follows a prop is set while rendering, so no frame shows the old value)
	if (!same(held.seen, server)) {
		now = follow(held, server);
		setHeld(now);
	}
	const set = useCallback(
		(update: T | ((previous: T) => T)) =>
			setHeld((h) => ({
				...h,
				value:
					typeof update === "function"
						? (update as (previous: T) => T)(h.value)
						: update,
			})),
		[],
	);
	const load = useCallback(
		() =>
			setHeld((h) => ({
				...h,
				base: h.seen,
				value: h.seen,
				over: [],
			})),
		[],
	);
	const saved = useCallback(
		(sent: T, kept: T = sent) =>
			setHeld((h) => ({
				...h,
				base: kept,
				// what was typed in while the save ran stays; every other field takes what neod keeps
				value: merge(sent, h.value, kept),
				over: [],
			})),
		[],
	);
	return {
		value: now.value,
		set,
		meanwhile: now.over.some(
			(key) => !same(fieldOf(now.value, key), fieldOf(now.seen, key)),
		),
		load,
		saved,
	};
}
