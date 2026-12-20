import { Navigate } from "@tanstack/react-router";
import { type AnyPageDef, definePage } from "@/page-def";
import { ImageProjectPage, resolveImageTab } from "./images/ImageProjectPage";
import { ContainersPage } from "./lists/ContainersPage";
import { ImagesPage } from "./lists/ImagesPage";
import { NetworksPage } from "./lists/NetworksPage";
import { VolumesPage } from "./lists/VolumesPage";
import { ContainerLogsPage } from "./logs/ContainerLogsPage";
import { StacksPage } from "./StacksPage";
import { resolveStackTab, StackDetailPage } from "./stack/StackDetailPage";
import { STACK_TABS } from "./stack/tabs";
import { NewStackWizard } from "./wizard/NewStackWizard";

export const dockerPages: AnyPageDef[] = [
	definePage({
		path: "/docker",
		app: "docker",
		group: "dockerLists",
		windowKey: () => "docker",
		title: () => "Docker",
		render: () => <StacksPage />,
	}),
	definePage({
		path: "/docker/containers",
		app: "docker",
		group: "dockerLists",
		windowKey: () => "docker",
		title: () => "Docker",
		render: () => <ContainersPage />,
	}),
	definePage({
		path: "/docker/images",
		app: "docker",
		group: "dockerLists",
		windowKey: () => "docker",
		title: () => "Docker",
		render: () => <ImagesPage />,
	}),
	/** `/docker/images/<name>/<tab>`: an image project (files, builds, settings). Static segments beat `$name`. */
	definePage({
		path: "/docker/images/$name/$tab",
		app: "docker",
		windowKey: ({ name }) => `image:${name}`,
		title: ({ name }) => name,
		parent: () => "/docker/images",
		render: ({ params }) => (
			<ImageProjectPage name={params.name} tab={resolveImageTab(params.tab)} />
		),
	}),
	definePage({
		path: "/docker/volumes",
		app: "docker",
		group: "dockerLists",
		windowKey: () => "docker",
		title: () => "Docker",
		render: () => <VolumesPage />,
	}),
	definePage({
		path: "/docker/networks",
		app: "docker",
		group: "dockerLists",
		windowKey: () => "docker",
		title: () => "Docker",
		render: () => <NetworksPage />,
	}),
	/** `/docker/containers/<id>/logs`: the logs of one container, stack or not (both views). */
	definePage({
		path: "/docker/containers/$id/logs",
		app: "docker",
		// the first 12 characters: the short and the full id of one container are one window
		windowKey: ({ id }) => `logs:${id.slice(0, 12)}`,
		title: ({ id }) => `Logs ${id.slice(0, 12)}`,
		parent: () => "/docker/containers",
		render: ({ params }) => <ContainerLogsPage id={params.id} />,
	}),
	definePage({
		path: "/docker/new",
		app: "docker",
		windowKey: () => "docker/new",
		title: () => "New stack",
		parent: () => "/docker",
		render: () => <NewStackWizard />,
	}),
	/** `/docker/<name>`: the Overview tab. Static routes (`/docker/new`, the list pages) win over it. */
	definePage({
		path: "/docker/$name",
		app: "docker",
		windowKey: ({ name }) => `stack:${name}`,
		title: ({ name }) => name,
		parent: () => "/docker",
		render: ({ params }) => (
			<StackDetailPage name={params.name} tab="overview" tabs={STACK_TABS} />
		),
	}),
	/** `/docker/<name>/<tab>`; an unknown tab shows Overview. */
	definePage({
		path: "/docker/$name/$tab",
		app: "docker",
		windowKey: ({ name }) => `stack:${name}`,
		title: ({ name }) => name,
		parent: () => "/docker",
		render: ({ params }) => (
			<StackDetailPage
				name={params.name}
				tab={resolveStackTab(params.tab, STACK_TABS)}
				tabs={STACK_TABS}
			/>
		),
	}),
	/** `/docker/<name>/deployments/<job>`: the Deployments tab with one deploy's log open. */
	definePage({
		path: "/docker/$name/deployments/$job",
		app: "docker",
		windowKey: ({ name }) => `stack:${name}`,
		title: ({ name }) => name,
		parent: () => "/docker",
		render: ({ params }) => (
			<StackDetailPage
				name={params.name}
				tab="deployments"
				tabs={STACK_TABS}
				jobId={params.job}
			/>
		),
	}),
	/**
	 * The old address of a stack's logs in a window of their own. The logs are the stack's Logs tab now (nothing opens a
	 * second window): the row stays so a saved link or layout still resolves, and replaces itself with the tab.
	 */
	definePage({
		path: "/docker/$name/logview",
		app: "docker",
		windowKey: ({ name }) => `logs:stack:${name}`,
		title: ({ name }) => `${name} logs`,
		parent: () => "/docker",
		render: ({ params }) => (
			<Navigate
				to={`/docker/${encodeURIComponent(params.name)}/logs`}
				replace
			/>
		),
	}),
];
