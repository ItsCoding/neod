import { type RefObject, useLayoutEffect, useState } from "react";
import { NARROW_BELOW } from "./layout";

/**
 * The browser's own width, for `filesLayout`. It is stored again only when it crosses the boundary, so dragging a window's
 * edge does not draw the list anew at every pixel. A box without a width (a hidden pane, a minimized window) says nothing:
 * it keeps what it had.
 */
export function useOwnWidth(
	box: RefObject<HTMLElement | null>,
): number | undefined {
	const [width, setWidth] = useState<number>();
	useLayoutEffect(() => {
		const element = box.current;
		if (!element) return;
		const measure = (next: number) => {
			if (next <= 0) return;
			setWidth((was) =>
				was !== undefined && was < NARROW_BELOW === next < NARROW_BELOW
					? was
					: next,
			);
		};
		// before the first paint, so a narrow browser does not flash the wide bar
		measure(element.offsetWidth);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((entries) => {
			for (const entry of entries) measure(entry.contentRect.width);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [box]);
	return width;
}
