import { ServerId } from "@neo/shared";
import { Navigate } from "@tanstack/react-router";
import { type AnyPageDef, definePage } from "@/page-def";
import { ItemPage } from "./item/ItemPage";
import { OverviewPage } from "./overview/OverviewPage";
import { ServerPage } from "./servers/ServerPage";
import { SettingsPage } from "./settings/SettingsPage";
import { parseFilter, parseKindFilter, parseResultFilter } from "./shell/model";
import { serverHref } from "./shell/nav";
import { StoragePage } from "./storage/StoragePage";
import { TakeoutPage } from "./takeout/TakeoutPage";
import { TimelinePage } from "./timeline/TimelinePage";

const text = (value: unknown) =>
	typeof value === "string" && value !== "" ? value : undefined;

// Backups: one window (`backups`). The four roots are `/backups` (`?filter=never|failed|overdue|off|protected`),
// `/backups/timeline` (`?kind=&result=`), `/backups/storage` and `/backups/settings`; an item is `/backups/item/<id>` with the
// tab as the next segment (`backups`, `browse`, `included`, `schedule`; Browse takes `?point=`); a server is `/backups/server/<id>`.
export const backupsPages: AnyPageDef[] = [
	definePage({
		path: "/backups",
		app: "backups",
		validateSearch: (raw) => ({ filter: parseFilter(raw.filter) ?? undefined }),
		windowKey: () => "backups",
		title: () => "Backups",
		render: ({ search }) => <OverviewPage filter={search.filter ?? null} />,
	}),
	definePage({
		path: "/backups/timeline",
		app: "backups",
		validateSearch: (raw) => ({
			kind: parseKindFilter(raw.kind),
			result: parseResultFilter(raw.result),
		}),
		windowKey: () => "backups",
		title: () => "Backups",
		parent: () => "/backups",
		render: ({ search }) => (
			<TimelinePage kind={search.kind} result={search.result} />
		),
	}),
	definePage({
		path: "/backups/storage",
		app: "backups",
		windowKey: () => "backups",
		title: () => "Backups",
		parent: () => "/backups",
		render: () => <StoragePage />,
	}),
	definePage({
		path: "/backups/settings",
		app: "backups",
		// `?server=<id>` is the old link of a server's details: it goes to the server's page
		validateSearch: (raw) => ({
			server:
				typeof raw.server === "string" && ServerId.safeParse(raw.server).success
					? raw.server
					: undefined,
		}),
		windowKey: () => "backups",
		title: () => "Backups",
		parent: () => "/backups",
		render: ({ search }) =>
			search.server ? (
				<Navigate to={serverHref(search.server)} replace />
			) : (
				<SettingsPage />
			),
	}),
	definePage({
		path: "/backups/photos-import",
		app: "backups",
		windowKey: () => "backups",
		title: () => "Backups",
		parent: () => "/backups",
		render: () => <TakeoutPage />,
	}),
	definePage({
		path: "/backups/server/$id",
		app: "backups",
		windowKey: () => "backups",
		title: () => "Backups",
		parent: () => "/backups",
		render: ({ params }) => <ServerPage key={params.id} serverId={params.id} />,
	}),
	definePage({
		path: "/backups/item/$id",
		app: "backups",
		validateSearch: (raw) => ({ point: text(raw.point) }),
		windowKey: () => "backups",
		title: () => "Backups",
		parent: () => "/backups",
		render: ({ params, search }) => (
			<ItemPage key={params.id} id={params.id} point={search.point} />
		),
	}),
	definePage({
		path: "/backups/item/$id/$tab",
		app: "backups",
		validateSearch: (raw) => ({ point: text(raw.point) }),
		windowKey: () => "backups",
		title: () => "Backups",
		parent: () => "/backups",
		render: ({ params, search }) => (
			<ItemPage
				key={params.id}
				id={params.id}
				tab={params.tab}
				point={search.point}
			/>
		),
	}),
];

/** `/settings/backups`: the row stays in the table (the Settings rows list it); it renders the redirect to the app. */
export const settingsBackupsRedirect: AnyPageDef = definePage({
	path: "/settings/backups",
	app: "backups",
	windowKey: () => "backups",
	title: () => "Backups",
	parent: () => "/settings",
	render: () => <Navigate to="/backups" replace />,
});
