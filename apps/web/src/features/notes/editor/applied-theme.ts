import { useSyncExternalStore } from "react";

// The theme that is on the page, for what is drawn with its colours built in. On its own, so that a drawing outside the
// editor does not bring the editor with it.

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
