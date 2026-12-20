const SEPARATOR = " — ";

/**
 * "App — Page", the title of a window in the title bar and the Window menu (P-47). Just "App" when the page has no name of
 * its own or already carries the app's name. Kept free of imports: the screen chrome of the native apps uses it too.
 */
export function composeTitle(
	app: string,
	page: string | null | undefined,
): string {
	const name = page?.trim();
	if (!name || name === app) return app;
	if (name.startsWith(`${app}${SEPARATOR}`) || name.startsWith(`${app}:`))
		return name;
	if (name.startsWith(`${app} `)) return name;
	return `${app}${SEPARATOR}${name}`;
}
