import {
	type AppId,
	type Level,
	NETWORK_TEXT,
	type Network,
} from "@neo/shared";

/** What each app allows from this network (`access.mine.levels`). */
export type Levels = Record<AppId, Level>;

/**
 * The access apps a desktop app is made of (the server's map, by what each app's pages call). The Overview belongs to none: it
 * is open, and each card on it is judged by the server on its own. An app that is not here is treated as open; the server is the
 * one that decides, this only decides what to show.
 */
const OF_DESKTOP_APP: Readonly<Record<string, readonly AppId[]>> = {
	assistant: ["assistant"],
	machines: ["machines"],
	docker: ["docker"],
	terminal: ["hostTerminal", "shells"],
	notes: ["notes"],
	activity: ["activity"],
	network: ["network"],
	store: ["docker"],
	disk: ["activity"],
	files: ["files"],
	browser: ["serviceApps"],
	service: ["serviceApps"],
	maintenance: ["settings"],
	settings: ["settings"],
	backups: ["settings"],
	drop: ["drop"],
	memory: ["memory"],
};

export const accessAppsOf = (desktopApp: string): readonly AppId[] =>
	OF_DESKTOP_APP[desktopApp] ?? [];

/** Whether the app is to be offered: one of its access apps is not hidden (or it has none, or the levels are not known). */
export function mayOpen(
	levels: Levels | undefined,
	desktopApp: string,
): boolean {
	const apps = accessAppsOf(desktopApp);
	if (!levels || apps.length === 0) return true;
	return apps.some((app) => levels[app] !== "hidden");
}

/** The thin banner of a view only app: its text. */
export type ViewOnly = { text: string };

export function viewOnlyOf(input: {
	app: string;
	levels: Levels | undefined;
	network: Network | undefined;
}): ViewOnly | null {
	const { levels, network } = input;
	if (!levels || !network) return null;
	const shown = accessAppsOf(input.app).filter((a) => levels[a] !== "hidden");
	if (shown.length === 0) return null;
	// Something here can be changed: no banner.
	if (shown.some((a) => levels[a] === "full")) return null;
	const from = `View only from ${NETWORK_TEXT[network]}`;
	if (network === "lan")
		return { text: `${from} · change it in Settings › Access by network` };
	return { text: `${from} · changes need your LAN` };
}
