/**
 * What the access policy refused, waiting until this network may do more: a live feed that was not allowed, a view that said
 * so. `AccessProvider` calls `allowedMore` when a level goes up; each waiting one asks again, once. A terminal, a console or
 * a note also asks once when the page is looked at again (`watchReturn`): a level may have gone down and up in between.
 */
import { useCallback, useEffect, useRef, useState } from "react";

const waiting = new Set<() => void>();
/** Those of `waiting` that also ask when the page is looked at again. */
const returning = new Set<() => void>();

/** Runs `again` the next time a level goes up; the returned function takes it back. */
export function onceAllowedMore(
	again: () => void,
	{ onReturn = false }: { onReturn?: boolean } = {},
): () => void {
	waiting.add(again);
	if (onReturn) returning.add(again);
	return () => {
		waiting.delete(again);
		returning.delete(again);
	};
}

function ask(which: ReadonlySet<() => void>): void {
	const now = [...which];
	// all of them first: one that is refused again registers again, for the next time
	for (const again of now) {
		waiting.delete(again);
		returning.delete(again);
	}
	for (const again of now) again();
}

/** A level went up: everything that was waiting asks again. */
export function allowedMore(): void {
	ask(waiting);
}

const TICK_MS = 5_000;
/** A tick this late means the computer slept. */
const SLEPT_MS = 20_000;

/**
 * Watches for the page being looked at again: shown after it was hidden, or awake after the computer slept. Mounted once by
 * `AccessProvider`; the returned function ends it.
 */
export function watchReturn(): () => void {
	let last = Date.now();
	let later: ReturnType<typeof setTimeout> | undefined;
	const shown = () => {
		if (document.visibilityState === "visible") ask(returning);
	};
	const tick = setInterval(() => {
		const now = Date.now();
		const slept = now - last > SLEPT_MS;
		last = now;
		if (!slept) return;
		// a moment later: what was sent while it slept, a refusal among it, may arrive after this tick
		clearTimeout(later);
		later = setTimeout(shown, TICK_MS);
	}, TICK_MS);
	document.addEventListener("visibilitychange", shown);
	return () => {
		clearInterval(tick);
		clearTimeout(later);
		document.removeEventListener("visibilitychange", shown);
	};
}

/**
 * For a subscription one component holds: `attempt` belongs to the dependencies of its effect, and `refused` is called when
 * the server says this network may not. Both are stable between attempts.
 */
export function useRetryWhenAllowed(): readonly [number, () => void] {
	const [attempt, setAttempt] = useState(0);
	const cancel = useRef<(() => void) | undefined>(undefined);
	useEffect(() => () => cancel.current?.(), []);
	const refused = useCallback(() => {
		cancel.current?.();
		cancel.current = onceAllowedMore(() => setAttempt((n) => n + 1));
	}, []);
	return [attempt, refused];
}
