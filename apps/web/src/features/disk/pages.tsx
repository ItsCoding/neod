import { Navigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { type AnyPageDef, definePage } from "@/page-def";
import { DrivesPage } from "./drives/DrivesPage";
import { OverviewPage } from "./OverviewPage";
import { SpacePage } from "./space/SpaceView";
import { NasSharesPage, VmReservePage } from "./storage/pages";
import { WherePage } from "./where/WherePage";

const boxSearch = (raw: Record<string, unknown>): { box?: string } =>
	raw.box === undefined ? {} : { box: String(raw.box) };

const row = (
	path: string,
	render: (args: {
		params: Record<string, string>;
		/** The computer the address names; only the Overview and the Space view are about one. */
		search: { box?: string };
	}) => ReactNode,
	title = "Disk",
	parent?: string,
) =>
	definePage({
		path,
		app: "disk",
		validateSearch: boxSearch,
		windowKey: () => "disk",
		title: () => title,
		...(parent ? { parent: () => parent } : {}),
		render,
	});

// Disk: one window; the section is the second segment (`/disk/space`). The Space view takes the scanned root and the folder as
// one percent-encoded segment each (`/disk/space/%2F/%2Fvar%2Flib`, see `diskHref`), because the one query of
// Home's links is `?box=<id>`: the computer the Overview and the Space view are about.
export const diskPages: AnyPageDef[] = [
	row("/disk", ({ search }) => <OverviewPage box={search.box} />),
	row(
		"/disk/space",
		({ search }) => <SpacePage box={search.box} />,
		"Disk",
		"/disk",
	),
	row(
		"/disk/space/$root",
		({ params, search }) => <SpacePage root={params.root} box={search.box} />,
		"Disk",
		"/disk/space",
	),
	row(
		"/disk/space/$root/$path",
		({ params, search }) => (
			<SpacePage root={params.root} path={params.path} box={search.box} />
		),
		"Disk",
		"/disk/space",
	),
	row("/disk/nas", () => <NasSharesPage />, "Disk", "/disk"),
	row("/disk/where", () => <WherePage />, "Disk", "/disk"),
	// A drive's sheet has an address of its own (Home items link to it). Both rows share a `mountKey`, so opening and closing it
	// keeps the list where it is.
	definePage({
		path: "/disk/drives",
		app: "disk",
		windowKey: () => "disk",
		title: () => "Disk",
		parent: () => "/disk",
		mountKey: "disk-drives",
		render: () => <DrivesPage />,
	}),
	definePage({
		path: "/disk/drives/$box/$key",
		app: "disk",
		windowKey: () => "disk",
		title: () => "Disk",
		parent: () => "/disk/drives",
		mountKey: "disk-drives",
		render: ({ params }) => (
			<DrivesPage open={{ box: params.box, key: params.key }} />
		),
	}),
	// Mounts became Drives: the old address (a saved link, layout or Home item) still resolves.
	row(
		"/disk/mounts",
		() => <Navigate to="/disk/drives" replace />,
		"Disk",
		"/disk",
	),
	row("/disk/reserve", () => <VmReservePage />, "Disk", "/disk"),
];

/** Where each section of the old Settings > Storage page went. */
const OLD_SECTIONS: Record<string, string> = {
	nas: "/disk/nas",
	nfs: "/disk/nas",
	shares: "/disk/nas",
	mounts: "/disk/drives",
	"vm-pool": "/disk/reserve",
	reserve: "/disk/reserve",
	vm: "/disk/reserve",
};

/** Keeps the query of the old address (`?focus=nas`) on the new one. */
const keepSearch = (raw: Record<string, unknown>) => raw;

const redirect = (to: string, search: Record<string, unknown>) => (
	<Navigate to={to} search={search as never} replace />
);

/**
 * `/settings/storage` and its sub-addresses: Storage moved into the Disk app. The rows stay in the table so a saved link, layout or
 * Home item still resolves; each takes the place of itself with the page that now holds the part, query included.
 */
export const settingsStorageRedirects: AnyPageDef[] = [
	definePage({
		path: "/settings/storage",
		app: "disk",
		validateSearch: keepSearch,
		windowKey: () => "disk",
		title: () => "Disk",
		parent: () => "/settings",
		render: ({ search }) => redirect("/disk/nas", search),
	}),
	definePage({
		path: "/settings/storage/$section",
		app: "disk",
		validateSearch: keepSearch,
		windowKey: () => "disk",
		title: () => "Disk",
		parent: () => "/settings/storage",
		render: ({ params, search }) =>
			redirect(OLD_SECTIONS[params.section] ?? "/disk/nas", search),
	}),
];
