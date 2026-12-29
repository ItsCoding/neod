import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PAGES } from "@/pages";
import { APP_NAVS } from "./app-navs";

/**
 * The classic layout goes away only where every classic-only page and element has a native home (native UI spec 12.1). This is
 * the checklist, as a test: when one of them stops holding, the classic layout must not be removed (or must come back).
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("preconditions of removing the classic layout", () => {
	it("every built-in app is native", () => {
		for (const [id, nav] of Object.entries(APP_NAVS))
			expect(nav.native, id).toBe(true);
	});

	it("every page row that is not a root of its app has a parent screen", () => {
		const rootPaths = new Set(
			Object.values(APP_NAVS).flatMap((nav) =>
				nav.roots.map((root) => root.href.split("?")[0]),
			),
		);
		// Rows that are roots without being a section of their app's sidebar: the app's own start page, or a redirect.
		const ownRoots = new Set([
			"/home",
			"/settings",
			"/backups",
			"/notes",
			"/files",
			// Drop is one page, its list: no sections of its own.
			"/drop",
			"/assistant",
			"/terminal",
			"/terminal/sessions",
			// The tab rows: each tab is a root of its app.
			"/activity/$tab",
			"/maintenance/$tab",
			// Disk use with another computer's numbers: the box is a switch of the section (it replaces the address), and the
			// sidebar and the phone's tabs still show Disk use. No back: there is nothing above it but the section itself.
			"/activity/use/$box",
		]);
		const orphans = PAGES.filter(
			(page) =>
				!page.parent && !rootPaths.has(page.path) && !ownRoots.has(page.path),
		).map((page) => page.path);
		expect(orphans).toEqual([]);
	});

	it("no row closes its window on leave any more", () => {
		expect(PAGES.filter((page) => "closeOnLeave" in page)).toEqual([]);
	});

	it("every classic-only element has a home with a test that names it", () => {
		const missing = HOMES.filter(
			(home) => !existsSync(join(SRC, home.test)),
		).map((home) => `${home.element}: ${home.test}`);
		expect(missing).toEqual([]);
	});
});

/** Spec 12.2: each classic-only element, where it lives now, and the test file that covers it. */
const HOMES: readonly { element: string; home: string; test: string }[] = [
	{
		element:
			"Command palette (Cmd/Ctrl+K, /) with New machine, New stack, Host terminal, Toggle theme, Keyboard shortcuts and every page",
		home: "the desktop launcher; on the phone the App library search",
		test: "features/desktop/DesktopShell.urls.test.tsx",
	},
	{
		element: "the search words of every classic page",
		home: "the apps' keywords",
		test: "features/desktop/builtin-apps.test.ts",
	},
	{
		element: "G + letter chords",
		home: "the desktop keyboard",
		test: "features/desktop/keyboard.test.ts",
	},
	{
		element: "the chords in the shortcuts dialog",
		home: "the desktop shortcuts dialog",
		test: "features/desktop/ShortcutsDialog.test.tsx",
	},
	{
		element: "Settings > Backups page",
		home: "the Backups app",
		test: "features/backups/BackupsApp.test.tsx",
	},
	{
		element:
			"Avatar menu: Settings, theme, Command menu, Keyboard shortcuts, Log out",
		home: "the menu bar's account menu (desktop)",
		test: "features/desktop/MenuBar.test.tsx",
	},
	{
		element: "Avatar menu on a phone, and the footer's version and host",
		home: "Settings > This device (phone), About neod (desktop)",
		test: "features/desktop/AboutDialog.test.tsx",
	},
	{
		element: "Top bar host label and attention",
		home: "the menu bar's status items",
		test: "features/native/shell-entry.test.tsx",
	},
	{
		element: "Tab row and phone tab bar",
		home: "the Dock (desktop) and the phone dock",
		test: "features/native/shell-entry.test.tsx",
	},
	{
		element: "Unencrypted-connection banner",
		home: "the banner of both shells",
		test: "features/desktop/DesktopShell.test.tsx",
	},
	{
		element: "Terminal session tab strip",
		home: "the Terminal's title-bar tabs",
		test: "features/terminal/TerminalApp.test.tsx",
	},
	{
		element: "withToasts (the takeover toast per Terminal page)",
		home: "mounted once by both shells",
		test: "features/native/entry.test.tsx",
	},
	{
		element: "Settings list (/settings on a phone)",
		home: "the Settings root list",
		test: "features/settings/SettingsApp.test.tsx",
	},
	{
		element: "Docker SubNav and DockerLayout",
		home: "the Docker sidebar and pill tabs",
		test: "features/docker/DockerLayout.test.tsx",
	},
	{
		element: "Default view on login",
		home: "Open at start (Appearance & Dock)",
		test: "features/settings/desktop/DesktopSettingsPage.test.tsx",
	},
	{
		element: "the page URLs and /",
		home: "the shell is the layout of every page address",
		test: "features/native/entry.test.tsx",
	},
];
