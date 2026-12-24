import { useRouter } from "@tanstack/react-router";
import { useCallback } from "react";
import { type GoState, useGo } from "@/components/shell/nav";
import { useAppHost } from "@/features/native/app-host";

/**
 * Goes to `href` in place of the current screen when the app has a screen stack of its own: a filter chip changes the address
 * without adding a step to go back through. Outside the native shell it is a plain `go`.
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

/** The address of an item page, with its tab when it is not the first. */
export function itemHref(id: string, tab?: string): string {
	const base = `/backups/item/${encodeURIComponent(id)}`;
	return tab && tab !== "backups" ? `${base}/${tab}` : base;
}

/** The address of a server's page. */
export function serverHref(id: string): string {
	return `/backups/server/${encodeURIComponent(id)}`;
}
