import { createRoute, redirect } from "@tanstack/react-router";
import { matchPage } from "@/pages";
import { shellRoute } from "@/routes/_shell";

/**
 * `/desktop` stays as an alias of `/` (spec 4.3): it opens the start app. `/desktop?open=<href>` goes to the page `<href>`
 * (REPLACE, so the alias is not a history entry); any other `open` (`svc:<routeId>`, a value that is no page) is read by the
 * shell, which opens a web app or ignores it.
 */
export const desktopRoute = createRoute({
	getParentRoute: () => shellRoute,
	path: "/desktop",
	validateSearch: (search: Record<string, unknown>) => ({
		open: typeof search.open === "string" ? search.open : undefined,
	}),
	beforeLoad: ({ search }) => {
		if (search.open && matchPage(search.open))
			throw redirect({ href: search.open, replace: true });
	},
});
