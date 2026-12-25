// Which rows of a long table are drawn: the ones on the screen with a margin around them, and the ones that have to stay
// (the focused one, the one being typed in). The others are only as much room. All rows are of one height.
import { type RefObject, useLayoutEffect, useState } from "react";

/** A table with fewer rows than this draws them all. */
export const VIRTUAL_FROM = 200;
const AROUND = 15;
/** The range moves in steps, so that not every pixel of scrolling draws anew. */
const STEP = 10;
const ROW_HEIGHT = 36;

export type Part = { row: number } | { gap: number; after: number };

export function useRowWindow(
	table: RefObject<HTMLTableElement | null>,
	count: number,
	/** Indexes that are drawn wherever they are. */
	keep: readonly number[],
): { parts: Part[]; height: number } {
	const virtual = count >= VIRTUAL_FROM;
	const [at, setAt] = useState({
		from: 0,
		to: AROUND * 3,
		height: ROW_HEIGHT,
	});

	useLayoutEffect(() => {
		if (!virtual) return;
		const scroller = table.current?.closest<HTMLElement>(".db-scroll");
		if (!scroller) return;
		const read = () => {
			const drawn = table.current?.querySelector<HTMLElement>("tr[data-row]");
			const height = drawn?.offsetHeight || ROW_HEIGHT;
			const first = Math.floor(scroller.scrollTop / height);
			const shown = Math.ceil((scroller.clientHeight || 600) / height);
			const from = Math.max(0, Math.floor((first - AROUND) / STEP) * STEP);
			const to = Math.ceil((first + shown + AROUND) / STEP) * STEP;
			setAt((now) =>
				now.from === from && now.to === to && now.height === height
					? now
					: { from, to, height },
			);
		};
		read();
		scroller.addEventListener("scroll", read, { passive: true });
		const size =
			typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
		size?.observe(scroller);
		return () => {
			scroller.removeEventListener("scroll", read);
			size?.disconnect();
		};
	}, [virtual, table]);

	const rows = new Set<number>();
	// Fewer rows than before (a search) can leave the range behind the end.
	const from = virtual
		? Math.min(at.from, Math.max(0, count - (at.to - at.from)))
		: 0;
	const to = virtual ? Math.min(count, at.to) : count;
	for (let row = from; row < to; row++) rows.add(row);
	for (const row of keep) if (row >= 0 && row < count) rows.add(row);

	const parts: Part[] = [];
	let next = 0;
	for (const row of [...rows].sort((a, b) => a - b)) {
		if (row > next) parts.push({ gap: row - next, after: next });
		parts.push({ row });
		next = row + 1;
	}
	if (count > next) parts.push({ gap: count - next, after: next });
	return { parts, height: at.height };
}
