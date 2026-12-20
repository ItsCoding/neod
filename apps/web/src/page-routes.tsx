import {
	type AnyRoute,
	createRoute,
	Outlet,
	useMatch,
	useParams,
	useSearch,
} from "@tanstack/react-router";
import type { AnyPageDef } from "@/page-def";
import { PAGE_GROUPS, PAGES } from "@/pages";

type GroupName = NonNullable<AnyPageDef["group"]>;

/**
 * One route's component: the page's `render` with the route's params and validated search. Every route of the table has this one
 * component (its row travels as the route's `staticData`), and the route's `remountDeps` key (`def.mountKey ?? routeId`) tells React
 * when it is the same page: every row has its own key, so a move between two rows starts the page fresh (as when each row had its
 * own inline component), except rows that share a `mountKey` (the Assistant's `/assistant` and `/assistant/$chatId`), which keep
 * the page mounted.
 */
function PageRoute() {
	const { def } = useMatch({
		strict: false,
		select: (match) => match.staticData as unknown as { def: AnyPageDef },
	});
	const params = useParams({ strict: false }) as Record<string, string>;
	const search = useSearch({ strict: false }) as Record<string, unknown>;
	return def.render({ params, search });
}

export type PageRoutesOptions = {
	pages?: readonly AnyPageDef[];
};

/**
 * The routes of the page table under `parent`, for a window's or an app's own router: one route per row, plus one layout route
 * per `group` that holds its rows. Static segments beat `$params`, so the order of the table does not matter.
 */
export function buildPageRoutes(
	parent: AnyRoute,
	{ pages = PAGES }: PageRoutesOptions = {},
): AnyRoute[] {
	const result: AnyRoute[] = [];
	const layouts = new Map<GroupName, AnyRoute>();
	const members = new Map<GroupName, AnyRoute[]>();

	const layoutOf = (name: GroupName): AnyRoute => {
		let layout = layouts.get(name);
		if (!layout) {
			const { id, layout: render } = PAGE_GROUPS[name];
			layout = createRoute({
				getParentRoute: () => parent,
				id,
				component: () => render(<Outlet />),
			}) as AnyRoute;
			layouts.set(name, layout);
			members.set(name, []);
			result.push(layout);
		}
		return layout;
	};

	for (const def of pages) {
		const container = def.group ? layoutOf(def.group) : parent;
		const route = createRoute({
			getParentRoute: () => container,
			path: def.path,
			validateSearch: def.validateSearch,
			staticData: { def } as unknown as undefined,
			component: PageRoute,
			// TanStack keys the route component by this: a route of its own for every row, one key for the rows of a `mountKey`.
			remountDeps: ({ routeId }) => def.mountKey ?? routeId,
		}) as AnyRoute;
		if (def.group) members.get(def.group)?.push(route);
		else result.push(route);
	}
	for (const [name, layout] of layouts)
		layout.addChildren(members.get(name) ?? []);
	return result;
}

/**
 * The routes of the page table under the native shell's layout: one per row, with the row's path and nothing to render. They are
 * there so that the router knows which addresses are pages (anything else is the shell's "This page does not exist."); the
 * shell itself opens the app of the address. No `validateSearch`: the app that opens the page validates its own search.
 */
export function buildShellRoutes(
	parent: AnyRoute,
	{ pages = PAGES }: PageRoutesOptions = {},
): AnyRoute[] {
	return pages.map(
		(def) =>
			createRoute({
				getParentRoute: () => parent,
				path: def.path,
			}) as AnyRoute,
	);
}
