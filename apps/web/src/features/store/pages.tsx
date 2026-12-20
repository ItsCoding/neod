import type { ReactNode } from "react";
import { type AnyPageDef, definePage } from "@/page-def";
import { AppListPage } from "./AppListPage";
import { AppPage } from "./AppPage";
import { DiscoverPage } from "./DiscoverPage";
import { lastStoreList } from "./return-place";
import { Wizard } from "./wizard/Wizard";

const shared = {
	app: "store" as const,
	windowKey: () => "store",
	title: () => "App Store",
};

const row = (path: string, render: () => ReactNode) =>
	definePage({ ...shared, path, parent: () => "/store", render });

// The App Store: one window over the catalog on this box.
export const storePages: AnyPageDef[] = [
	definePage({ ...shared, path: "/store", render: () => <DiscoverPage /> }),
	definePage({
		...shared,
		path: "/store/all",
		parent: () => "/store",
		validateSearch: (raw: Record<string, unknown>): { q?: string } =>
			typeof raw.q === "string" || typeof raw.q === "number"
				? { q: String(raw.q) }
				: {},
		render: ({ search }) => <AppListPage kind="all" query={search.q ?? ""} />,
	}),
	row("/store/installed", () => <AppListPage kind="installed" />),
	definePage({
		...shared,
		path: "/store/category/$name",
		parent: () => "/store",
		render: ({ params }) => <AppListPage kind="category" name={params.name} />,
	}),
	definePage({
		...shared,
		path: "/store/source/$name",
		parent: () => "/store",
		render: ({ params }) => <AppListPage kind="source" name={params.name} />,
	}),
	definePage({
		...shared,
		path: "/store/install/$key",
		parent: (params) => `/store/app/${params.key}`,
		render: ({ params }) => <Wizard key={params.key} appKey={params.key} />,
	}),
	definePage({
		...shared,
		path: "/store/app/$key",
		parent: () => lastStoreList().href,
		render: ({ params }) => <AppPage key={params.key} appKey={params.key} />,
	}),
];
