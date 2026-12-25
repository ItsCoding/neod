// Small hooks of the drawn things.
import { DIFF_KEY } from "@neo/shared";
import { useEditorRef } from "platejs/react";
import {
	type RefObject,
	useEffect,
	useState,
	useSyncExternalStore,
} from "react";

/** A comparison of versions shows everything: nothing is folded or behind a tab there. */
export function useShowsAll(): boolean {
	const editor = useEditorRef();
	return DIFF_KEY in editor.plugins;
}

/** True once the element has come near the screen: a page of many formulas draws the ones that are looked at. */
export function useSeen(ref: RefObject<Element | null>): boolean {
	const [seen, setSeen] = useState(
		() => typeof IntersectionObserver === "undefined",
	);
	useEffect(() => {
		const element = ref.current;
		if (seen || !element) return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
			},
			{ rootMargin: "600px" },
		);
		observer.observe(element);
		return () => observer.disconnect();
	}, [ref, seen]);
	return seen;
}

const themeNow = () =>
	document.documentElement.getAttribute("data-theme") === "light"
		? "light"
		: "dark";

function watchTheme(changed: () => void) {
	const observer = new MutationObserver(changed);
	observer.observe(document.documentElement, {
		attributeFilter: ["data-theme"],
	});
	return () => observer.disconnect();
}

export const useAppliedTheme = () => useSyncExternalStore(watchTheme, themeNow);

/** Counts up when the browser has a connection again: what could not be loaded without one is asked for again. */
export function useReconnects() {
	const [count, setCount] = useState(0);
	useEffect(() => {
		const again = () => setCount((n) => n + 1);
		window.addEventListener("online", again);
		return () => window.removeEventListener("online", again);
	}, []);
	return count;
}
