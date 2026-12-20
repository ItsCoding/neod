/**
 * The title in the phone's navigation bar (P-92). The bar is never blank: on a root whose large title is still on screen it
 * names the app (the large title below it names the screen); once the large title has scrolled away, and on every other
 * screen, it carries the screen's own title.
 */
export function barTitle(input: {
	/** The screen's own title (`useScreen`, else the page table's title of the address). */
	screen: string;
	/** The app's name ("Backups"). */
	app: string;
	/** The screen shows a large title under the bar and it has not scrolled away. */
	largeShown: boolean;
}): string {
	const screen = input.screen.trim();
	if (input.largeShown) return input.app || screen;
	return screen || input.app;
}
