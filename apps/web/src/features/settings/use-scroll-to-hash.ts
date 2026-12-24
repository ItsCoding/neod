import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

/**
 * Scrolls to the element whose id is the address's fragment, inside the page's own `.set` (the returned ref), once the page is
 * drawn and again when `ready` turns true (what stands above has loaded and pushed the target down). Not the router's own
 * scrolling, which looks through the whole document.
 */
export function useScrollToHash(ready: boolean) {
	const page = useRef<HTMLDivElement>(null);
	const hash = useRouterState({ select: (s) => s.location.hash });
	// biome-ignore lint/correctness/useExhaustiveDependencies: `ready` is a reason to scroll again, not a value read
	useEffect(() => {
		if (!hash) return;
		[...(page.current?.querySelectorAll("[id]") ?? [])]
			.find((element) => element.id === hash)
			?.scrollIntoView({ block: "start" });
	}, [hash, ready]);
	return page;
}
