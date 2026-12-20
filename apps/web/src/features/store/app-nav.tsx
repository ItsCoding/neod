import { useRouterState } from "@tanstack/react-router";
import { useGo } from "@/components/shell/nav";
import { AppSidebar } from "@/features/native/AppSidebar";
import type { AppNav } from "@/features/native/app-navs";
import type { SidebarSection } from "@/features/native/sidebar-model";
import { sourceName } from "./AppRow";
import { useCatalog } from "./queries";
import { SearchField } from "./SearchField";
import {
	categoriesOf,
	categoryHref,
	sourceHref,
	sourcesOf,
} from "./store-model";
import "./store.css";

const ROOTS: AppNav["roots"] = [
	{ id: "discover", label: "Discover", href: "/store", icon: "sparkles" },
	{ id: "all", label: "All apps", href: "/store/all", icon: "grid" },
	{
		id: "installed",
		label: "Installed",
		href: "/store/installed",
		icon: "check-circle",
	},
];

/** The store's sidebar: the search field, the three lists, and the categories and sources of the catalog on this box. */
function StoreSidebar() {
	const go = useGo();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const { data, isError } = useCatalog();
	const sections: SidebarSection[] = [
		{ id: "roots", items: ROOTS.map(({ ...root }) => root) },
		{
			id: "categories",
			title: "Categories",
			loading: !data && !isError,
			empty: isError ? "Could not read the catalog" : "No apps yet",
			items: categoriesOf(data?.apps ?? []).map((c) => ({
				id: `category:${c.name}`,
				label: c.label,
				href: categoryHref(c.name),
				icon: c.icon,
			})),
		},
		{
			id: "sources",
			title: "Sources",
			loading: !data && !isError,
			empty: isError ? "Could not read the catalog" : "No apps yet",
			items: sourcesOf(data?.apps ?? []).map((s) => ({
				id: `source:${s.name}`,
				label: sourceName[s.name],
				href: sourceHref(s.name),
				icon: "layers",
				count: s.count,
			})),
		},
	];
	return (
		<div className="sto-side">
			<SearchField />
			<AppSidebar
				app="store"
				sections={sections}
				pathname={pathname}
				onNavigate={go}
			/>
		</div>
	);
}

export const storeNav: AppNav = {
	app: "store",
	native: true,
	roots: ROOTS,
	Sidebar: StoreSidebar,
};
