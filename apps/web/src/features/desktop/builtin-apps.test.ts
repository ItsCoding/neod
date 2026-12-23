import { describe, expect, it } from "vitest";
import { APP_NAVS } from "@/features/native/app-navs";
import { windowKeyOf } from "@/pages";
import { appsFor, BUILTIN_APPS, DEFAULT_PINS } from "./builtin-apps";
import { openApp } from "./dock-model";
import { cascade } from "./geometry";
import { openHref } from "./open-href";
import { createInitialState } from "./reducer";
import { createController, createDesktopStore } from "./store";

describe("built-in apps", () => {
	it("each page app's launch key is the page table's window key for its launch href", () => {
		for (const app of BUILTIN_APPS) {
			if (app.launchHref === undefined) continue;
			expect(windowKeyOf(app.launchHref), app.id).toBe(app.launchKey);
		}
	});

	it("every action leads to a page of the same app", () => {
		for (const app of BUILTIN_APPS) {
			for (const action of app.actions ?? []) {
				expect(windowKeyOf(action.href), action.href).not.toBeNull();
			}
		}
	});

	it("Activity opens wide enough for the CPU and Memory columns of the process list", () => {
		const activity = BUILTIN_APPS.find((app) => app.id === "activity");
		if (!activity) throw new Error("no Activity app");
		// processes.css drops the two columns under 1240 px of the app: the window without its two borders of 1 px
		const needs = 1240 + 2;
		const opened = (w: number, h: number) =>
			cascade(
				0,
				activity.defaultSize,
				{ x: 0, y: 0, w, h },
				activity.minSize ?? { w: 320, h: 200 },
			).w;
		expect(opened(1440, 840)).toBeGreaterThanOrEqual(needs);
		expect(opened(1366, 700)).toBeGreaterThanOrEqual(needs);
		// a screen that is too small: as wide as fits
		expect(opened(1200, 700)).toBeLessThan(1200);
	});

	// The classic command palette is gone: what it found by a word, the launcher finds in the app's keywords (and the phone's app
	// library, which searches the same keywords). The table is the classic palette's own: label, feature and search terms.
	it.each([
		["Overview", "home", "home dashboard status"],
		["Machines", "machines", "vm virtual machines libvirt kvm"],
		["Docker", "docker", "containers stacks compose"],
		["Terminal", "terminal", "ssh shell console"],
		["Notes", "notes", "notes write pages documents markdown"],
		[
			"Activity",
			"activity",
			"activity monitor cpu memory load resources usage disks events",
		],
		[
			"Maintenance",
			"updates",
			"maintenance updates apt upgrade vulnerabilities cve changelog security",
		],
		["Assistant", "assistant", "assistant chat agent ai claude"],
		["Settings", "settings", "preferences configuration"],
		[
			"Backups",
			"settings.backups",
			"backups restore snapshots schedule repository history",
		],
	] as const)(
		"the app %s is found by every search term of the classic palette",
		(title, feature, terms) => {
			const app = appsFor([feature]).find(
				(candidate) => candidate.title === title,
			);
			expect(app, title).toBeDefined();
			const words = `${app?.title} ${app?.kw}`.toLowerCase().split(/\s+/);
			for (const term of terms.split(" ")) expect(words, term).toContain(term);
		},
	);

	it("the classic palette's actions are still offered: New machine, New stack, Host terminal", () => {
		const actions = (id: string) =>
			Object.fromEntries(
				(BUILTIN_APPS.find((app) => app.id === id)?.actions ?? []).map((a) => [
					a.label,
					a.href,
				]),
			);
		expect(actions("machines")).toMatchObject({
			"New machine": "/machines/new",
		});
		expect(actions("docker")).toMatchObject({ "New stack": "/docker/new" });
		expect(actions("terminal")).toMatchObject({
			"Host terminal": "/terminal/new?target=host",
		});
	});

	it("filters by feature", () => {
		const ids = (features: Parameters<typeof appsFor>[0]) =>
			appsFor(features).map((app) => app.id);
		// the Disk app is on every host (owner decision), whatever the features
		expect(ids(["home", "machines"])).toEqual([
			"home",
			"machines",
			"disk",
			"drop",
		]);
		expect(ids(["terminal", "settings"])).toEqual([
			"terminal",
			"files",
			"settings",
			"disk",
			"drop",
		]);
		expect(ids([])).toEqual(["disk", "drop"]);
	});

	it("Network is a single-window app of the activity feature, launched at /network, and not pinned by default", () => {
		expect(appsFor(["activity"]).map((app) => app.id)).toEqual([
			"activity",
			"network",
			"disk",
			"drop",
		]);
		expect(appsFor(["home"]).map((app) => app.id)).not.toContain("network");
		expect(BUILTIN_APPS.find((app) => app.id === "network")).toMatchObject({
			title: "Network",
			icon: "network",
			feature: "activity",
			single: true,
			defaultSize: { w: 1040, h: 680 },
			minSize: { w: 420, h: 320 },
			launchHref: "/network",
			launchKey: "network",
		});
		expect(windowKeyOf("/network/devices")).toBe("network");
		expect(windowKeyOf("/network/traffic")).toBe("network");
		expect(DEFAULT_PINS).not.toContain("network");
	});

	it("Backups is an app of the settings.backups feature, launched at /backups, and not pinned by default", () => {
		expect(appsFor(["settings.backups"]).map((app) => app.id)).toEqual([
			"disk",
			"drop",
			"backups",
		]);
		expect(appsFor(["settings"]).map((app) => app.id)).not.toContain("backups");
		expect(BUILTIN_APPS.find((app) => app.id === "backups")).toMatchObject({
			title: "Backups",
			icon: "archive",
			tone: "teal",
			feature: "settings.backups",
			single: true,
			defaultSize: { w: 980, h: 680 },
			minSize: { w: 420, h: 320 },
			launchHref: "/backups",
			launchKey: "backups",
		});
		expect(DEFAULT_PINS).not.toContain("backups");
	});

	it("the Browser and the service app come with desktop.services; the service app is hidden and never pinned", () => {
		const apps = appsFor(["desktop.services"]);
		expect(apps.map((app) => app.id)).toEqual([
			"browser",
			"service",
			"disk",
			"drop",
		]);
		expect(apps.find((app) => app.id === "browser")?.hidden).toBeUndefined();
		// One Browser window with its tabs in the title bar (native UI B1.1): a second launch focuses it.
		expect(apps.find((app) => app.id === "browser")?.single).toBe(true);
		expect(apps.find((app) => app.id === "service")?.hidden).toBe(true);
		expect(DEFAULT_PINS).not.toContain("service");
	});

	it("Notes is a single-window app of the notes feature, launched at /notes; a note's deep link is the same window", () => {
		expect(appsFor(["notes"]).map((app) => app.id)).toEqual([
			"notes",
			"disk",
			"drop",
		]);
		expect(appsFor(["home", "terminal"]).map((app) => app.id)).not.toContain(
			"notes",
		);
		const notes = BUILTIN_APPS.find((app) => app.id === "notes");
		expect(notes).toMatchObject({
			feature: "notes",
			single: true,
			launchHref: "/notes",
			launchKey: "notes",
		});
		expect(windowKeyOf("/notes/abcdefghij12")).toBe("notes");
		expect(DEFAULT_PINS).not.toContain("notes");
	});

	it("opening a note's deep link focuses the Notes window instead of opening a second one", () => {
		const c = createController({
			store: createDesktopStore(
				createInitialState({ x: 0, y: 0, w: 1200, h: 700 }),
			),
		});
		const first = openHref(c, BUILTIN_APPS, "/notes");
		const second = openHref(c, BUILTIN_APPS, "/notes/abcdefghij12");
		const windows = Object.values(c.store.getState().windows);
		expect(windows).toHaveLength(1);
		expect(second).toBe(first);
		expect(windows[0]?.href).toBe("/notes/abcdefghij12");
	});

	it("the default pins are apps", () => {
		const all = new Set(BUILTIN_APPS.map((app) => app.id));
		for (const pin of DEFAULT_PINS) expect(all.has(pin)).toBe(true);
	});

	it("Files is a multi-window page app of the terminal feature, launched at /files", () => {
		const files = BUILTIN_APPS.find((app) => app.id === "files");
		expect(files).toMatchObject({
			feature: "terminal",
			single: false,
			launchHref: "/files",
			launchKey: "files",
		});
		expect(DEFAULT_PINS).not.toContain("files");
	});
});

describe("openApp", () => {
	const app = (id: string) => {
		const found = BUILTIN_APPS.find((a) => a.id === id);
		if (!found) throw new Error(`no app ${id}`);
		return found;
	};
	const fresh = () =>
		createController({
			store: createDesktopStore(
				createInitialState({ x: 0, y: 0, w: 1200, h: 700 }),
			),
		});
	const wins = (c: ReturnType<typeof fresh>) =>
		Object.values(c.store.getState().windows);

	it("Files: every launch opens a new window with an instance of its own, a New window too", () => {
		const c = fresh();
		const first = openApp(c, app("files"));
		const second = openApp(c, app("files"));
		const third = openApp(c, app("files"), { forceNew: true });
		expect(new Set([first, second, third]).size).toBe(3);
		expect(wins(c)).toHaveLength(3);
		expect(new Set(wins(c).map((w) => w.key)).size).toBe(3);
		for (const win of wins(c)) {
			expect(win.key).toMatch(/^files:[a-z0-9]+$/);
			expect(win.href).toBe(
				`/files?instance=${win.key.slice("files:".length)}`,
			);
			expect(win.title).toBe("Files");
		}
	});

	it("'Open' from the Dock menu of a single-instance page app with no window opens its start page", () => {
		const c = fresh();
		openApp(c, app("machines"), { forceNew: true });
		expect(wins(c)).toMatchObject([
			{ app: "machines", key: "machines", href: "/machines" },
		]);
	});
});

describe("openHref", () => {
	const apps = appsFor(["home", "machines", "docker", "terminal", "settings"]);
	const fresh = () =>
		createController({
			store: createDesktopStore(
				createInitialState({ x: 0, y: 0, w: 1200, h: 700 }),
			),
		});
	const wins = (c: ReturnType<typeof fresh>) =>
		Object.values(c.store.getState().windows);

	it("opens one window per page key and focuses the existing one (list to detail, duplicate click)", () => {
		// An app that is not native yet; Machines is one window per app now, so it is switched back for this case.
		const nav = APP_NAVS.machines;
		const before = { ...nav };
		nav.native = false;
		try {
			const c = fresh();
			const a = openHref(c, apps, "/machines/web01");
			const b = openHref(c, apps, "/machines/web01/console");
			expect(b).toBe(a);
			expect(wins(c)).toHaveLength(1);
			// The same key navigates to the newest href.
			expect(wins(c)[0]?.href).toBe("/machines/web01/console");
			openHref(c, apps, "/machines/db");
			expect(wins(c).map((w) => w.key)).toEqual([
				"machine:web01",
				"machine:db",
			]);
			openHref(c, apps, "/machines/web01");
			expect(c.store.getState().focused).toBe(a);
			expect(wins(c)).toHaveLength(2);
		} finally {
			Object.assign(nav, before);
		}
	});

	it("opens the one window of a native app for every page of it, and focuses it", () => {
		const c = fresh();
		const a = openHref(c, apps, "/machines/web01");
		expect(openHref(c, apps, "/machines/web01/console")).toBe(a);
		expect(openHref(c, apps, "/machines/db")).toBe(a);
		expect(openHref(c, apps, "/machines/new")).toBe(a);
		expect(wins(c)).toHaveLength(1);
		expect(wins(c)[0]).toMatchObject({
			key: "machines",
			href: "/machines/new",
		});
		expect(c.store.getState().focused).toBe(a);
	});

	it("takes title, app and key from the page row", () => {
		const c = fresh();
		openHref(c, apps, "/docker/blog/logs");
		expect(wins(c)[0]).toMatchObject({
			app: "docker",
			key: "docker",
			title: "blog",
			href: "/docker/blog/logs",
		});
	});

	it("Files windows: a link without an instance opens a new window, one with an instance comes to that window", () => {
		const c = fresh();
		const a = openHref(c, apps, "/files?path=%2Fetc");
		const b = openHref(c, apps, "/files?path=%2Fetc");
		expect(a).not.toBe(b);
		expect(wins(c)).toHaveLength(2);
		for (const win of wins(c)) {
			expect(win.key).toMatch(/^files:[a-z0-9]+$/);
			expect(win.href).toBe(`/files?path=%2Fetc&instance=${win.key.slice(6)}`);
			expect(win.title).toBe("Files: etc");
		}
		// a window by its instance: the same window, now at the new folder
		const key = wins(c)[0]?.key.slice(6);
		const again = openHref(c, apps, `/files?instance=${key}&path=%2Fvar`);
		expect(again).toBe(a);
		expect(wins(c)).toHaveLength(2);
		expect(wins(c)[0]?.href).toBe(`/files?instance=${key}&path=%2Fvar`);
		expect(c.store.getState().focused).toBe(a);
		// a new instance token is a window of its own, kept by a reload (the key comes from the address)
		const other = openHref(c, apps, "/files?instance=zzz9");
		expect(other).not.toBe(a);
		expect(wins(c).map((w) => w.key)).toContain("files:zzz9");
		expect(wins(c)).toHaveLength(3);
	});

	it("ignores hrefs that are not pages and pages of apps this host does not have", () => {
		const c = fresh();
		expect(openHref(c, apps, "/nowhere")).toBeNull();
		expect(openHref(c, apps, "https://elsewhere.test/")).toBeNull();
		expect(openHref(c, appsFor(["home"]), "/machines")).toBeNull();
		expect(wins(c)).toHaveLength(0);
	});

	it("a wizard is a screen of its app's window: opening it moves that window, it opens no second one", () => {
		const c = fresh();
		const first = openHref(c, apps, "/machines");
		const wizard = openHref(c, apps, "/machines/new");
		expect(wizard).toBe(first);
		expect(wins(c)).toHaveLength(1);
		expect(wins(c)[0]?.href).toBe("/machines/new");
	});
});
