import { Navigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { settingsBackupsRedirect } from "@/features/backups/pages";
import { settingsStorageRedirects } from "@/features/disk/pages";
import { type AnyPageDef, definePage } from "@/page-def";
import { AboutPage } from "./about/AboutPage";
import { AccessPage } from "./access/AccessPage";
import { AdvancedPage } from "./advanced/AdvancedPage";
import { BoxesPage } from "./boxes/BoxesPage";
import { HardwareCheckPage } from "./boxes/hardware/HardwareCheckPage";
import { HardwareComparePage } from "./boxes/hardware/HardwareComparePage";
import { HardwareResultPage } from "./boxes/hardware/HardwareResultPage";
import { boxSearch } from "./boxes/useSettingsBox";
import { SetupPage } from "./checklist/SetupPage";
import { CloudflarePage } from "./cloudflare/CloudflarePage";
import { DateTimePage } from "./datetime/DateTimePage";
import { DesktopSettingsPage } from "./desktop/DesktopSettingsPage";
import { DevicePage } from "./device/DevicePage";
import { DockerSettingsPage } from "./docker/DockerSettingsPage";
import { GuestPage } from "./guests/GuestPage";
import { GuestsPage } from "./guests/GuestsPage";
import { KeysPage } from "./KeysPage";
import { LogsPage } from "./logs/LogsPage";
import { NamesPage } from "./network/NamesPage";
import { TailscalePage } from "./network/TailscalePage";
import { NotificationsPage } from "./notifications/NotificationsPage";
import { PowerPage } from "./power/PowerPage";
import { SignInPage } from "./SecurityKeysPage";
import { SettingsPage } from "./SettingsPage";
import { SoonPage } from "./SoonPage";
import { LEGACY_ADDRESSES, SETTINGS_SECTIONS } from "./sections";
import { SignInOutsidePage } from "./sign-in-outside/SignInOutsidePage";
import { TerminalSettingsPage } from "./terminal/TerminalSettingsPage";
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
 * Old Settings addresses that saved links, window layouts and sent messages still use (`LEGACY_ADDRESSES`). Each row stays in
 * the table and takes the place of itself with the page that now holds the part.
 */
const legacyRedirects = LEGACY_ADDRESSES.map(({ from, to, hash }) =>
	settingsPage(from, () => <Navigate to={to} hash={hash} replace />),
);
/** `/settings/connectivity` (a stub that only pointed there) is Network > Automation, where the checks live. */
const connectivityRedirect = definePage({
	path: "/settings/connectivity",
	app: "network",
	windowKey: () => "network",
	title: () => "Network",
	parent: () => "/settings",
	render: () => <Navigate to="/network/automation" replace />,
});

/** The pages that are not built yet, one row each. */
const soonPages = SETTINGS_SECTIONS.filter((s) => s.soon !== undefined).map(
	({ id, href }) => settingsPage(href, () => <SoonPage id={id} />),
);

// Settings: every sub page is the one Settings window.
export const settingsPages: AnyPageDef[] = [
	definePage({
		path: "/settings",
		app: "settings",
		windowKey: () => "settings",
		title: () => "Settings",
		render: () => <SettingsPage />,
	}),
	...legacyRedirects,
	...soonPages,
	settingsPage("/settings/setup", () => <SetupPage />),
	settingsPage("/settings/sign-in", () => <SignInPage />),
	settingsPage("/settings/keys", () => <KeysPage />),
	settingsPage("/settings/access", () => <AccessPage />),
	settingsPage("/settings/advanced", () => <AdvancedPage />),
	settingsPage("/settings/names", () => <NamesPage />),
	settingsPage("/settings/tailscale", () => <TailscalePage />),
	settingsPage("/settings/terminal", () => <TerminalSettingsPage />),
	...settingsStorageRedirects,
	settingsPage("/settings/cloudflare", () => <CloudflarePage />),
	settingsBackupsRedirect,
	settingsPage("/settings/datetime", () => <DateTimePage />),
	settingsPage("/settings/appearance", () => <DesktopSettingsPage />),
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
	settingsPage("/settings/sign-in-outside", () => <SignInOutsidePage />),
	// both are about one computer: the box is in the address, so that a reload and a copied link show it again
	definePage({
		path: "/settings/power",
		app: "settings",
		windowKey: () => "settings",
		title: () => "Settings",
		parent: () => "/settings",
		validateSearch: boxSearch,
		render: ({ search }) => <PowerPage box={search.box} />,
	}),
	definePage({
		path: "/settings/logs",
		app: "settings",
		windowKey: () => "settings",
		title: () => "Settings",
		parent: () => "/settings",
		validateSearch: (raw): { box?: string; source?: string } => ({
			...boxSearch(raw),
			...(raw.source === undefined ? {} : { source: String(raw.source) }),
		}),
		render: ({ search }) => (
			<LogsPage box={search.box} source={search.source} />
		),
	}),
];
