// Sets data-theme on <html> before the first paint, so Auto with a light system does not flash dark until the app mounts.
// Same rules as src/lib/theme.tsx: a stored "light" or "dark" is a choice (a "dark" without the migration marker is the old
// default of the first provider and counts as Auto); anything else follows the system; dark where the browser cannot say.
(() => {
	let theme = "dark";
	try {
		const stored = localStorage.getItem("neo-theme");
		const chosen =
			stored === "light" ||
			(stored === "dark" && localStorage.getItem("neo-theme:v2") !== null);
		if (chosen) theme = stored;
		else if (window.matchMedia?.("(prefers-color-scheme: light)").matches)
			theme = "light";
	} catch {
		try {
			if (window.matchMedia?.("(prefers-color-scheme: light)").matches)
				theme = "light";
		} catch {
			// Nothing to ask: dark, as the tokens default.
		}
	}
	document.documentElement.dataset.theme = theme;
})();
