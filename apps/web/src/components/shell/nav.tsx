import { useRouter, useRouterState } from "@tanstack/react-router";
import {
	type ComponentProps,
	createContext,
	useCallback,
	useContext,
} from "react";
import { followApproval } from "@/lib/approve-link";
import { panelName } from "@/lib/host";
import { useWindow } from "@/lib/window";
import { Mark } from "../brand";

/** The host as the shell names it: `name · os` from host.info, the browser's own host name until that is known. */
export const hostLabel = (info?: {
	name?: string;
	hostname: string;
	os: string;
}) => (info ? `${hostName(info)} · ${info.os}` : location.hostname);

/**
 * Just the name of the host (the top bar label): the one the owner gave this server, else its host name. The operating system
 * goes into its tooltip.
 */
export const hostName = (info?: { name?: string; hostname: string }) =>
	info ? panelName(info) : location.hostname;

export const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);
/** The command-menu modifier as shown to the user. */
export const modKey = () => (isMac() ? "⌘" : "Ctrl");

/**
 * Navigation of components that sit outside every page router. The Desktop view provides `href => wm.open(href)` for its
 * launcher, menus and notifications; each window provides `null` again, so that inside a window `useGo` reaches the
 * window's own router (and its navigation blocker). The classic view never provides it.
 */
export const GoOverrideContext = createContext<((href: string) => void) | null>(
	null,
);

export function useGo() {
	const override = useContext(GoOverrideContext);
	const router = useRouter({ warn: false });
	return useCallback(
		(href: string, state?: GoState) => {
			// the link of a waiting browser is no page: its popup comes forward
			if (followApproval(href)) return;
			if (override) override(href);
			else if (router && state) router.history.push(href, state);
			else if (router) router.history.push(href);
			// No router at all (a component rendered on its own): the browser is the only thing left that can navigate.
			else window.location.assign(href);
		},
		[router, override],
	);
}

/**
 * History state of the navigation that follows a save, a create or a delete (`go(href, DONE)`, `replace(href, DONE)`): the
 * work is stored or the thing is gone, so nothing on the screen is lost with it and nobody is asked, whatever the screen
 * still holds. Its hold is only let go after the next render, and a form of the deleted thing never lets go. One place reads
 * it: the router of an app or a window (`createWindowRouter`). Never for a step the owner takes to give work up or move on.
 */
export const DONE = { neodDone: true } as const;
export type GoState = typeof DONE;

/** A plain primary-button click, the only kind that may be turned into client-side navigation. */
export const isPlainClick = (event: {
	button: number;
	metaKey: boolean;
	ctrlKey: boolean;
	shiftKey: boolean;
	altKey: boolean;
}) =>
	event.button === 0 &&
	!(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

/** A client-side link that works for any path, including pages whose route does not exist yet. */
export function NavLink({
	href,
	onClick,
	onFollow,
	...props
}: ComponentProps<"a"> & {
	href: string;
	/** This page goes there (not on a click that opens a new tab or window): where a dialog or sheet closes itself. */
	onFollow?: () => void;
}) {
	const go = useGo();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const active = pathname === href || pathname.startsWith(`${href}/`);
	return (
		<a
			href={href}
			aria-current={active ? "page" : undefined}
			onClick={(event) => {
				onClick?.(event);
				if (event.defaultPrevented || !isPlainClick(event)) return;
				onFollow?.();
				event.preventDefault();
				go(href);
			}}
			{...props}
		/>
	);
}

export function Logo() {
	return <Mark />;
}

/**
 * `go(href)` that also closes the window it runs in: after a delete the detail window is gone and the list is shown.
 * The list is opened (or focused) first, then this window closes; in the classic view it is plain `go`.
 */
export function useGoAndClose() {
	const go = useGo();
	const win = useWindow();
	const router = useRouter({ warn: false });
	return useCallback(
		(href: string) => {
			// The window of a native app holds the whole app: the list is another screen of it, not another window.
			if (router && win?.holdsHref?.(href)) {
				router.history.replace(href);
				return;
			}
			go(href);
			win?.close();
		},
		[go, win, router],
	);
}
