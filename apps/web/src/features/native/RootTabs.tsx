import { type TabItem, Tabs } from "@/components/ui/tabs";
import { BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import { findApp } from "@/features/desktop/registry";
import { useFeatures } from "@/lib/features";
import type { AppNav, AppRoot } from "./app-navs";

const noCounts = (): Readonly<Record<string, number>> => ({});

/** The roots of an app that its features allow (an off feature hides the root, it is not disabled). */
export function visibleRoots(
	roots: readonly AppRoot[],
	features: readonly string[] | undefined,
): AppRoot[] {
	return roots.filter((r) => !r.feature || features?.includes(r.feature));
}

/** One root as a tab or pill: the same icon, count and dot as its sidebar row (design rule 1). */
export function rootTab(
	root: AppRoot,
	counts: Readonly<Record<string, number>>,
	dots?: Readonly<Record<string, boolean>>,
): TabItem {
	const count = counts[root.id] ?? root.count;
	return {
		id: root.id,
		label: root.label,
		href: root.href,
		icon: root.icon,
		...(count !== undefined ? { count } : {}),
		...(dots?.[root.id] ? { dot: true } : {}),
	};
}

/**
 * The tab strip of an app's roots, for the pages that show it themselves (a window too narrow for its sidebar, the classic
 * layout). One component for Network, Drop, Disk, Activity and Maintenance, so the strip says what the sidebar says: icon,
 * live count, attention dot. The tablist is named `<App> sections`.
 */
export function RootTabs({
	nav,
	current,
	dots,
	counts: given,
	label,
}: {
	nav: AppNav;
	current: string;
	/** Roots that need attention (a red dot on the tab). */
	dots?: Readonly<Record<string, boolean>>;
	/** Counts to show instead of the ones the app's own `useCounts` reads (a page that holds the lists already). */
	counts?: Readonly<Record<string, number>>;
	/** Overrides the default `<App> sections`. */
	label?: string;
}) {
	const features = useFeatures();
	const own = (nav.useCounts ?? noCounts)();
	const counts = given ?? own;
	const roots = visibleRoots((nav.useRoots ?? (() => nav.roots))(), features);
	if (roots.length < 2) return null;
	const title = findApp(BUILTIN_APPS, nav.app)?.title ?? nav.app;
	return (
		<Tabs
			className="tabs-flush"
			label={label ?? `${title} sections`}
			value={current}
			items={roots.map((r) => rootTab(r, counts, dots))}
		/>
	);
}
