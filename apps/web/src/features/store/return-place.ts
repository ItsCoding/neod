import { type RefObject, useLayoutEffect } from "react";

/** The list the owner looked at last and how far down they were: an app's page leads back there. */
let list = { href: "/store", title: "Discover" };
let top = 0;

export const lastStoreList = () => list;

/** The nearest box that scrolls: the window's main column, or the phone's screen. */
function scrollerOf(from: HTMLElement | null): HTMLElement | null {
	for (let el = from; el; el = el.parentElement)
		if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
	return null;
}

/**
 * A list page (`href`, `title`) comes back where it was left and another one starts at its top; so does an app's page
 * (no `href`), which keeps what is remembered.
 */
export function useStorePlace(
	page: RefObject<HTMLElement | null>,
	href: string | undefined,
	title: string | undefined,
) {
	useLayoutEffect(() => {
		const scroller = scrollerOf(page.current);
		if (href === undefined || title === undefined) {
			if (scroller) scroller.scrollTop = 0;
			return;
		}
		if (href !== list.href) top = 0;
		list = { href, title };
		if (!scroller) return;
		scroller.scrollTop = top;
		const keep = () => {
			top = scroller.scrollTop;
		};
		scroller.addEventListener("scroll", keep, { passive: true });
		return () => scroller.removeEventListener("scroll", keep);
	}, [page, href, title]);
}
