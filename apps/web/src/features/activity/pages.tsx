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

// Activity: one window; the tab is the second segment (`/activity/system`), the Overview is the plain `/activity`.
export const activityPages: AnyPageDef[] = [
	definePage({
		path: "/activity",
		app: "activity",
		windowKey: () => "activity",
		title: () => "Activity",
		render: () => <ActivityPage />,
	}),
	definePage({
		path: "/activity/$tab",
		app: "activity",
		windowKey: () => "activity",
		title: () => "Activity",
		render: ({ params }) => <ActivityPage tab={params.tab} />,
	}),
	// The breakdown screens: a row of the Containers or Machines tab opens one, back goes up to that tab.
	definePage({
		path: "/activity/containers/$name",
		app: "activity",
		windowKey: () => "activity",
		title: ({ name }) => name,
		parent: () => "/activity/containers",
		render: ({ params }) => <BreakdownScreen kind="stack" name={params.name} />,
	}),
	definePage({
		path: "/activity/vms/$name",
		app: "activity",
		windowKey: () => "activity",
		title: ({ name }) => name,
		parent: () => "/activity/vms",
		render: ({ params }) => <BreakdownScreen kind="vm" name={params.name} />,
	}),
	...networkRedirects,
];
