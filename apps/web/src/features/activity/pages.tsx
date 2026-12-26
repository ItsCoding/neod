import { Navigate } from "@tanstack/react-router";
import { type AnyPageDef, definePage } from "@/page-def";
import { ActivityPage } from "./ActivityPage";
import { BreakdownScreen } from "./BreakdownScreen";

/** Keeps the query of the old address (`?range=7d&dir=out`) on the new one. */
const keepSearch = (raw: Record<string, unknown>) => raw;

const redirectRow = (from: string, to: string) =>
	definePage({
		path: from,
		// the Network app's rows: a link into `/activity/connectivity` opens (or focuses) the Network window, not an Activity one
		app: "network",
		validateSearch: keepSearch,
		windowKey: () => "network",
		title: () => "Network",
		parent: () => "/network",
		render: ({ search }) => (
			<Navigate to={to} search={search as never} replace />
		),
	});

/**
 * Network, Connectivity and Speed were tabs of Activity and are pages of the Network app now. The rows stay in the table (a static
 * segment beats `/activity/$tab`) so a saved link, a layout or an old attention item still resolves, query included.
 */
const networkRedirects: AnyPageDef[] = [
	redirectRow("/activity/network", "/network/traffic"),
	redirectRow("/activity/connectivity", "/network/connectivity"),
	redirectRow("/activity/speed", "/network/speed"),
];

/** `?range=7` and `?range=30` of Disk use; today has none. The router's parser makes numbers of them. */
const useSearch = (raw: Record<string, unknown>): { range?: string } =>
	raw.range === undefined ? {} : { range: String(raw.range) };

/** Disk use with its box and range in the address; one page for both rows, so a switch keeps the order. */
const diskUsePage = (path: "/activity/use" | "/activity/use/$box") =>
	definePage({
		path,
		app: "activity",
		validateSearch: useSearch,
		windowKey: () => "activity",
		title: () => "Activity",
		mountKey: "activity-use",
		render: ({ params, search }) => (
			<ActivityPage
				tab="use"
				box={(params as { box?: string }).box}
				range={search.range}
			/>
		),
	});

/** `?box=` of a tab or a breakdown screen: the second box it is about (a link from Home names it). */
const boxSearch = (raw: Record<string, unknown>): { box?: string } =>
	raw.box === undefined ? {} : { box: String(raw.box) };

// Activity: one window; the tab is the second segment (`/activity/system`), the Overview is the plain `/activity`.
export const activityPages: AnyPageDef[] = [
	definePage({
		path: "/activity",
		app: "activity",
		windowKey: () => "activity",
		title: () => "Activity",
		validateSearch: boxSearch,
		render: ({ search }) => <ActivityPage box={search.box} />,
	}),
	definePage({
		path: "/activity/$tab",
		app: "activity",
		windowKey: () => "activity",
		title: () => "Activity",
		validateSearch: boxSearch,
		render: ({ params, search }) => (
			<ActivityPage tab={params.tab} box={search.box} />
		),
	}),
	diskUsePage("/activity/use"),
	diskUsePage("/activity/use/$box"),
	// The breakdown screens: a row of the Containers or Machines tab opens one, back goes up to that tab.
	definePage({
		path: "/activity/containers/$name",
		app: "activity",
		windowKey: () => "activity",
		title: ({ name }) => name,
		parent: () => "/activity/containers",
		validateSearch: boxSearch,
		render: ({ params, search }) => (
			<BreakdownScreen kind="stack" name={params.name} box={search.box} />
		),
	}),
	definePage({
		path: "/activity/vms/$name",
		app: "activity",
		windowKey: () => "activity",
		title: ({ name }) => name,
		parent: () => "/activity/vms",
		validateSearch: boxSearch,
		render: ({ params, search }) => (
			<BreakdownScreen kind="vm" name={params.name} box={search.box} />
		),
	}),
	...networkRedirects,
];
