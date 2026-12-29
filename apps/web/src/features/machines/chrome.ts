import { useRouter } from "@tanstack/react-router";
import { useCallback } from "react";
import { type GoState, useGo } from "@/components/shell/nav";
import { useAppHost } from "@/features/native/app-host";

/**
 * What the Machines pages draw themselves, given the shell around them (native UI spec 7). Inside an app frame the title,
 * subtitle and actions go to the window's title bar or the phone's navigation bar (`useScreen`), so the page header is not
 * drawn; outside one (the classic layout, a plain component test) the pages look as they did.
 */
export function useMachinesChrome(): {
	/** Inside the native shell: the screen declares its header through `useScreen`. */
	native: boolean;
	/**
	 * The page draws the Machines / Disk image library tabs itself: outside the shell, and in a window too narrow for the
	 * sidebar (under 640 px). A wide window has them in the sidebar, the phone as pills under the large title.
	 */
	ownTabs: boolean;
} {
	const host = useAppHost();
	return {
		native: host !== null,
		ownTabs: host === null || (host.kind === "window" && !host.wide),
	};
}

/**
 * Goes to `href` and takes the place of the current screen when the app has one stack of screens of its own (a wizard that
 * is done, a machine that is gone: nothing steps back to it). Outside the native shell it is a plain `go`.
 */
export function useReplace(): (href: string, state?: GoState) => void {
	const go = useGo();
	const router = useRouter({ warn: false });
	const native = useAppHost() !== null;
	return useCallback(
		(href: string, state?: GoState) => {
			if (!(native && router)) go(href, state);
			else if (state) router.history.replace(href, state);
			else router.history.replace(href);
		},
		[native, router, go],
	);
}
