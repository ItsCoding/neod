import type { DesktopPrefs } from "@neo/shared";
import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { setRegional } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { loadPrefs, savePrefs } from "./prefs";

/** The server's desktop preferences (spec 9.8). The query cache is the one copy the Settings section and the shell read. */
export const desktopPrefsKey = ["desktop", "prefs"] as const;

const prefsQuery = {
	queryKey: desktopPrefsKey,
	queryFn: () => trpcClient.desktop.prefs.get.query(),
	// The only writer is this page (and other browsers of the owner, which a reload picks up).
	staleTime: Number.POSITIVE_INFINITY,
} as const;

/** Keeps the browser's mirror of the preferences (what the shell starts from before the server answers) equal to the server's value. */
function mirror(prefs: DesktopPrefs | undefined) {
	if (!prefs) return;
	savePrefs(localStorage, prefs);
}

/** A slider drag is one request, not one per step. */
const SAVE_DELAY_MS = 300;

/**
 * Writes `next` to the server. The server takes the whole object and two devices write it (the phone's Dock pins, the
 * desktop's arrangement), so only the sections `next` changed against `base` (what the writer started from) are laid over the
 * server's current value: a section the other device changed meanwhile is not put back. Without a base, or when the server
 * cannot be read first, `next` goes as it is.
 */
export function writePrefs(
	next: DesktopPrefs,
	base: DesktopPrefs | undefined,
): Promise<DesktopPrefs> {
	return inTurn(() => writeNow(next, base));
}

/**
 * Stores the date and time form and resolves once the server has it, in turn with the other writes. For before a reload,
 * which would drop a save that still waits.
 */
export function keepRegional(
	regional: DesktopPrefs["regional"],
): Promise<DesktopPrefs> {
	return inTurn(async () => {
		const fresh = await trpcClient.desktop.prefs.get.query();
		return trpcClient.desktop.prefs.set.mutate({ ...fresh, regional });
	});
}

/**
 * One write at a time, whoever asks (a save of the shell, a view switch, Reset desktop): each reads the server after the one
 * before has landed, so two get-then-set pairs (or a pair and a reset) cannot interleave and put back each other's section.
 */
function inTurn<T>(write: () => Promise<T>): Promise<T> {
	const done = writing.then(write);
	writing = done.catch(() => undefined);
	return done;
}

let writing: Promise<unknown> = Promise.resolve();

/**
 * Counts the changes made in this page, by any writer of the shared cache (every `useDesktopPrefs`, the view switch). A
 * server's answer is shown only if no change was made after the one it answers: a newer change is in the cache already and
 * its own write follows.
 */
let edits = 0;

/** Shows `answer` unless this page changed something after change number `edit`. */
function showAnswer(
	client: QueryClient,
	edit: number,
	answer: DesktopPrefs,
): void {
	if (edit === edits) client.setQueryData(desktopPrefsKey, answer);
}

async function writeNow(
	next: DesktopPrefs,
	base: DesktopPrefs | undefined,
): Promise<DesktopPrefs> {
	let body = next;
	if (base) {
		try {
			const fresh = await trpcClient.desktop.prefs.get.query();
			if (fresh) {
				const changed = Object.fromEntries(
					(Object.keys(next) as (keyof DesktopPrefs)[])
						.filter(
							(key) => JSON.stringify(next[key]) !== JSON.stringify(base[key]),
						)
						.map((key) => [key, next[key]]),
				);
				body = { ...fresh, ...changed };
			}
		} catch {
			// The server could not be read first: send what this device has.
		}
	}
	return trpcClient.desktop.prefs.set.mutate(body);
}

/**
 * Reads the preferences and offers `save(next)`: the cache changes at once (the change shows up immediately), the whole object
 * goes to the server a moment later (the last value of a burst, the sections that changed laid over the server's current
 * value, see `writePrefs`), calls run one after the other, and a refused one puts the server's value back.
 */
export function useDesktopPrefs(enabled = true) {
	const client = useQueryClient();
	const query = useQuery({ ...prefsQuery, enabled });
	useEffect(() => mirror(query.data), [query.data]);
	// Not in an effect: what is drawn below this hook's caller writes its dates in the same pass.
	if (query.data) setRegional(query.data.regional);
	// What the shell started from while the server has not answered yet: this browser's mirror as it was at the first render
	// (the shell writes every change to it before it calls `save`, so it cannot be read again later).
	const startedFrom = useRef<DesktopPrefs | null>(null);
	startedFrom.current ??= loadPrefs(localStorage);
	const pending = useRef<{
		timer: ReturnType<typeof setTimeout>;
		value: DesktopPrefs;
		/** What the first save of the burst started from. */
		base: DesktopPrefs | undefined;
		/** The number of the change `value` is (see `edits`). */
		edit: number;
	} | null>(null);
	const mutation = useMutation({
		scope: { id: "desktop-prefs" },
		mutationFn: ({
			next,
			base,
		}: {
			next: DesktopPrefs;
			base: DesktopPrefs | undefined;
			edit: number;
		}) => writePrefs(next, base),
		// The server's answer is the value with the other device's sections laid in: show it, unless this page has changed
		// something since, from here or from another writer (that change is on its way and its answer follows).
		onSuccess: (answer, { edit }) => showAnswer(client, edit, answer),
		onError: () => client.invalidateQueries({ queryKey: desktopPrefsKey }),
	});
	const { mutate, reset } = mutation;
	const flush = useCallback(() => {
		const waiting = pending.current;
		if (!waiting) return;
		clearTimeout(waiting.timer);
		pending.current = null;
		mutate({ next: waiting.value, base: waiting.base, edit: waiting.edit });
	}, [mutate]);
	const save = useCallback(
		(next: DesktopPrefs) => {
			const base =
				pending.current?.base ??
				client.getQueryData<DesktopPrefs>(desktopPrefsKey) ??
				startedFrom.current ??
				undefined;
			if (pending.current) clearTimeout(pending.current.timer);
			void client.cancelQueries({ queryKey: desktopPrefsKey });
			setRegional(next.regional);
			client.setQueryData(desktopPrefsKey, next);
			edits += 1;
			pending.current = {
				value: next,
				base,
				edit: edits,
				timer: setTimeout(flush, SAVE_DELAY_MS),
			};
		},
		[client, flush],
	);
	// A window closed within the delay still saves its last change.
	useEffect(() => flush, [flush]);
	const resetAll = useMutation({
		scope: { id: "desktop-prefs" },
		// `edit` (the reset's change number) is for `onSuccess`.
		mutationFn: (_: { edit: number }) =>
			inTurn(() => trpcClient.desktop.prefs.reset.mutate()),
		onSuccess: (defaults, { edit }) => showAnswer(client, edit, defaults),
	});
	const resetMutate = resetAll.mutateAsync;
	const resetDesktop = useCallback(() => {
		// A reset is a change too: an answer to anything asked before it is not shown over its result.
		edits += 1;
		return resetMutate({ edit: edits });
	}, [resetMutate]);
	return {
		prefs: query.data,
		isPending: query.isPending,
		loadError: query.isError ? query.error : null,
		save,
		saveError: mutation.error,
		clearSaveError: reset,
		resetAll: resetDesktop,
		resetting: resetAll.isPending,
	};
}
