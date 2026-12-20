import { createRoute, lazyRouteComponent } from "@tanstack/react-router";
import { rootRoute } from "@/routes/__root";

/**
 * The component gallery (`/kit`) exists in dev builds only (`pnpm dev`); a production build neither routes to it nor ships it. It is
 * loaded only when opened, so it stays out of the main chunk.
 */
export const kitRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/kit",
	component: import.meta.env.DEV
		? lazyRouteComponent(() => import("@/routes/kit-page"), "KitPage")
		: undefined,
});
