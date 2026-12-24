import type { QueryClient } from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import {
	isLoggedOut,
	markLoggedOut,
	meQueryKey,
	setCsrfToken,
} from "@/lib/session";
import { trpcClient } from "@/lib/trpc";

/**
 * When the owner last logged out: in `localStorage` for the other tabs, in `sessionStorage` for this tab after a reload. The
 * sign-in page asks for no passkey by itself then (`justLoggedOut`): that would ask the owner straight back in.
 */
export const LOGGED_OUT_KEY = "neo-logged-out";

function rememberLogOut(): void {
	try {
		const at = String(Date.now());
		localStorage.setItem(LOGGED_OUT_KEY, at);
		sessionStorage.setItem(LOGGED_OUT_KEY, at);
	} catch {
		// No storage: the flag in memory (`isLoggedOut`) still covers this page until it is reloaded.
	}
}

/** True after a log out in this tab (also once it was reloaded), or in another tab since this page was opened. */
export function justLoggedOut(): boolean {
	if (isLoggedOut()) return true;
	try {
		return (
			sessionStorage.getItem(LOGGED_OUT_KEY) !== null ||
			Number(localStorage.getItem(LOGGED_OUT_KEY)) >= performance.timeOrigin
		);
	} catch {
		return false;
	}
}

/** There is a session again: a log out before it says nothing about the next time the session ends. */
export function forgetLogOut(): void {
	try {
		localStorage.removeItem(LOGGED_OUT_KEY);
		sessionStorage.removeItem(LOGGED_OUT_KEY);
	} catch {
		// As above.
	}
}

function forget(queryClient: QueryClient): void {
	setCsrfToken(null);
	markLoggedOut();
	rememberLogOut();
	queryClient.setQueryData(meQueryKey, null);
}

/**
 * Ends the session on purpose (the account menu's "Log out"). The auth gate then sees a signed-out visitor who chose to leave and
 * goes to /login.
 *
 * The page forgets the session only once the server ended it (or says there is none left: `UNAUTHENTICATED`). Any other failure
 * (the network is off, the host is down) leaves everything as it was and rethrows: the session is still valid on the server, and
 * so are the grants of the apps it opened in other tabs, so the page must not look logged out.
 */
export async function logOut(queryClient: QueryClient): Promise<void> {
	try {
		await trpcClient.auth.logout.mutate();
	} catch (cause) {
		if (neoCode(cause) !== "UNAUTHENTICATED") throw cause;
	}
	forget(queryClient);
}
