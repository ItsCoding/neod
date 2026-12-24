import { useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useRef } from "react";

/** What shows that the user has taken over the page: from then on nothing moves it for them. */
const INPUTS = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

/**
 * Goes to the element whose id is the address's fragment, inside the page's own `.set` (the returned ref): it takes the focus
 * once the page is drawn (not in a desktop window behind another) and is scrolled to, and again when `ready` turns true (what stands above has loaded and pushed the
 * target down) unless the user has scrolled, tapped or typed by then. Not the router's own scrolling, which looks through the
 * whole document.
 */
export function useScrollToHash(ready: boolean) {
	const page = useRef<HTMLDivElement>(null);
	const hash = useRouterState({ select: (s) => s.location.hash });
	const moved = useRef(false);
	const target = useCallback(
		() =>
			[...(page.current?.querySelectorAll<HTMLElement>("[id]") ?? [])].find(
				(element) => element.id === hash,
			),
		[hash],
	);
	useEffect(() => {
		if (!hash) return;
		moved.current = false;
		const takeOver = () => {
			moved.current = true;
		};
		for (const input of INPUTS)
			document.addEventListener(input, takeOver, {
				capture: true,
				passive: true,
			});
		// Focus raises a desktop window. A page that is only back after a reload, in a window behind another, takes none.
		const element = target();
		if (!element?.closest(".wm-win:not(.is-focus)"))
			element?.focus({ preventScroll: true });
		return () => {
			for (const input of INPUTS)
				document.removeEventListener(input, takeOver, { capture: true });
		};
	}, [hash, target]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `ready` is a reason to scroll again, not a value read
	useEffect(() => {
		if (!moved.current) target()?.scrollIntoView({ block: "start" });
	}, [target, ready]);
	return page;
}
