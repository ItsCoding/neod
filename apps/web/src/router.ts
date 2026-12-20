import {
	createRoute,
	createRouter,
	type RouterHistory,
} from "@tanstack/react-router";
import { buildShellRoutes } from "@/page-routes";
import { rootRoute } from "@/routes/__root";
import { shellRoute } from "@/routes/_shell";
import { desktopRoute } from "@/routes/desktop";
import { kitRoute } from "@/routes/kit";
import { loginRoute } from "@/routes/login";
import { setupRoute } from "@/routes/setup";

/** `/` is the start app: the shell opens it (the owner's "Open at start"), the address bar then says which page that is. */
const indexRoute = createRoute({
	getParentRoute: () => shellRoute,
	path: "/",
});

/** Any other address: a page of neo that does not exist. The shell says so and opens the start app. */
const unknownRoute = createRoute({
	getParentRoute: () => shellRoute,
	path: "$",
});

/**
 * `login`, `setup` and `kit` (dev builds only) stay hand-written; every page behind the sign-in is a route of the page table (`pages.tsx`) that
 * renders nothing: the native shell is the layout of all of them.
 */
const routeTree = rootRoute.addChildren([
	loginRoute,
	setupRoute,
	// The component gallery is a development tool: a production build has no `/kit` (it falls through to the unknown-page route).
	...(import.meta.env.DEV ? [kitRoute] : []),
	shellRoute.addChildren([
		indexRoute,
		desktopRoute,
		...buildShellRoutes(shellRoute),
		unknownRoute,
	]),
]);

export function createAppRouter(history?: RouterHistory) {
	return createRouter({ routeTree, history });
}
