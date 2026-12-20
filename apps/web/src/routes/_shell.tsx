import { createRoute, lazyRouteComponent } from "@tanstack/react-router";
import { rootRoute } from "@/routes/__root";

/**
 * The native shell as the layout of every page address (native UI spec 4.3): a pathless route with the auth gate, the
 * confirm dialog and the shell. The routes under it render nothing (`page-routes.tsx` `buildShellRoutes`): the shell
 * opens the app of the address it was loaded at and keeps the address bar on the app in front. One lazy chunk.
 */
export const shellRoute = createRoute({
	getParentRoute: () => rootRoute,
	id: "_shell",
	component: lazyRouteComponent(
		() => import("@/features/desktop/DesktopRoute"),
		"DesktopRoute",
	),
});
