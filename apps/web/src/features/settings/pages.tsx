import { Navigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { settingsBackupsRedirect } from "@/features/backups/pages";
import { settingsStorageRedirects } from "@/features/disk/pages";
import { type AnyPageDef, definePage } from "@/page-def";
import { AboutPage } from "./about/AboutPage";
import { AccessPage } from "./access/AccessPage";
import { ApiTokensPage } from "./api-tokens/ApiTokensPage";
import { BoxesPage } from "./boxes/BoxesPage";
import { HardwareCheckPage } from "./boxes/hardware/HardwareCheckPage";
import { HardwareComparePage } from "./boxes/hardware/HardwareComparePage";
import { HardwareResultPage } from "./boxes/hardware/HardwareResultPage";
import { CloudflarePage } from "./cloudflare/CloudflarePage";
import { DesktopSettingsPage } from "./desktop/DesktopSettingsPage";
import { DevicePage } from "./device/DevicePage";
import { DockerSettingsPage } from "./docker/DockerSettingsPage";
import { GuestPage } from "./guests/GuestPage";
import { GuestsPage } from "./guests/GuestsPage";
import { NetworkPage } from "./network/NetworkPage";
import { NotificationsPage } from "./notifications/NotificationsPage";
import { SecurityKeysPage } from "./SecurityKeysPage";
import { SettingsPage } from "./SettingsPage";
import { SystemPage } from "./system/SystemPage";
import { UpdatesPage } from "./updates/UpdatesPage";

/** A Settings sub page: the one Settings window, "up" is the Settings list. */
const settingsPage = (path: string, render: () => ReactNode) =>
	definePage({
		path,
		app: "settings",
		windowKey: () => "settings",
		title: () => "Settings",
		parent: () => "/settings",
		render,
	});

/**
 * Old Settings addresses that saved links, window layouts and the shell's own links still use. Each row stays in the table and
 * takes the place of itself with the page that now holds the part: `/settings/desktop` is Appearance & Dock, and
 * `/settings/connectivity` (a stub that only pointed there) is Network > Automation, where the checks live.
 */
const desktopRedirect = settingsPage("/settings/desktop", () => (
	<Navigate to="/settings/appearance" replace />
));
const connectivityRedirect = definePage({
	path: "/settings/connectivity",
	app: "network",
	windowKey: () => "network",
	title: () => "Network",
	parent: () => "/settings",
	render: () => <Navigate to="/network/automation" replace />,
});

// Settings: every sub page is the one Settings window.
export const settingsPages: AnyPageDef[] = [
	definePage({
		path: "/settings",
		app: "settings",
		windowKey: () => "settings",
		title: () => "Settings",
		render: () => <SettingsPage />,
	}),
	settingsPage("/settings/security", () => <SecurityKeysPage />),
	settingsPage("/settings/access", () => <AccessPage />),
	settingsPage("/settings/api-tokens", () => <ApiTokensPage />),
	settingsPage("/settings/network", () => <NetworkPage />),
	...settingsStorageRedirects,
	settingsPage("/settings/cloudflare", () => <CloudflarePage />),
	settingsBackupsRedirect,
	settingsPage("/settings/appearance", () => <DesktopSettingsPage />),
	desktopRedirect,
	settingsPage("/settings/boxes", () => <BoxesPage />),
	// the hardware check of a box: choose and run, the result of one check, two results side by side
	// (the one Settings window; "up" is the list of boxes)
	definePage({
		path: "/settings/boxes/check/$box",
		app: "settings",
		windowKey: () => "settings",
		title: () => "Settings",
		parent: () => "/settings/boxes",
		render: ({ params }) => <HardwareCheckPage boxId={params.box} />,
	}),
	definePage({
		path: "/settings/boxes/result/$id",
		app: "settings",
		windowKey: () => "settings",
		title: () => "Settings",
		parent: () => "/settings/boxes",
		render: ({ params }) => <HardwareResultPage id={params.id} />,
	}),
	definePage({
		path: "/settings/boxes/compare/$a/$b",
		app: "settings",
		windowKey: () => "settings",
		title: () => "Settings",
		parent: ({ a }) => `/settings/boxes/result/${a}`,
		render: ({ params }) => <HardwareComparePage a={params.a} b={params.b} />,
	}),
	settingsPage("/settings/system", () => <SystemPage />),
	settingsPage("/settings/about", () => <AboutPage />),
	settingsPage("/settings/docker", () => <DockerSettingsPage />),
	settingsPage("/settings/updates", () => <UpdatesPage />),
	connectivityRedirect,
	settingsPage("/settings/device", () => <DevicePage />),
	settingsPage("/settings/guests", () => <GuestsPage />),
	// one guest, in the one Settings window; "up" is the list of guests
	definePage({
		path: "/settings/guests/$id",
		app: "settings",
		windowKey: () => "settings",
		title: () => "Settings",
		parent: () => "/settings/guests",
		render: ({ params }) => <GuestPage id={params.id} />,
	}),
	settingsPage("/settings/notifications", () => <NotificationsPage />),
];
