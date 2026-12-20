import { useAppHost } from "@/features/native/app-host";

/**
 * What the Activity pages draw themselves, given the shell around them (native UI spec 7). Inside an app frame the title and
 * subtitle go to the window's title bar or the phone's navigation bar (`useScreen`), so the page header is not drawn; outside
 * one (the classic layout, a plain component test) the pages look as they did.
 */
export function useActivityChrome(): {
	/** Inside the native shell: the screen declares its header through `useScreen`. */
	native: boolean;
	/**
	 * The page draws its section tabs itself: outside the shell, and in a window too narrow for the sidebar (under 640 px).
	 * A wide window has them in the sidebar, the phone as pills under the large title.
	 */
	ownTabs: boolean;
	/** On the phone the navigation bar is the page header. */
	phone: boolean;
} {
	const host = useAppHost();
	return {
		native: host !== null,
		ownTabs: host === null || (host.kind === "window" && !host.wide),
		phone: host?.kind === "phone",
	};
}
