import type { QueryClient } from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import { markLoggedOut, meQueryKey, setCsrfToken } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";

function forget(queryClient: QueryClient): void {
	setCsrfToken(null);
	markLoggedOut();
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
