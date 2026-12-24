import { describe, expect, it, vi } from "vitest";
import { onBrowserTabRequest } from "./browser-launch";
import {
	buildDockModel,
	dockClickAction,
	magnifiedSize,
	newInstance,
	openApp,
	refOfWindow,
} from "./dock-model";
import { createInitialState, type OpenInput, reduce } from "./reducer";
import type { AppDef } from "./registry";
import { PLACEHOLDER_APPS } from "./test-apps";
import { testController } from "./test-utils";
import type { DesktopState, Win } from "./types";

const apps = PLACEHOLDER_APPS;
const area = { x: 0, y: 0, w: 1200, h: 700 };

function open(
	state: DesktopState,
	app: string,
	key = app,
	extra: Partial<OpenInput> = {},
) {
	return reduce(state, {
		type: "open",
		input: { app, key, title: key, single: false, ...extra },
	});
}
const idOf = (state: DesktopState, key: string) =>
	Object.values(state.windows).find((w) => w.key === key)?.id ?? "";
const entry = (
	state: DesktopState,
	id: string,
	pins = ["notes", "counter", "list"],
) => {
	const found = buildDockModel(state, apps, pins).apps.find(
		(e) => e.app.id === id,
	);
	if (!found) throw new Error(`no entry ${id}`);
	return found;
};

describe("buildDockModel", () => {
	it("lists the pinned apps in pin order, running or not", () => {
		const model = buildDockModel(createInitialState(area), apps, [
			"list",
			"notes",
		]);
		expect(model.apps.map((e) => e.app.id)).toEqual(["list", "notes"]);
		expect(model.apps.every((e) => e.windows.length === 0)).toBe(true);
	});

	it("ignores pins of unknown apps and duplicates", () => {
		const model = buildDockModel(createInitialState(area), apps, [
			"nope",
			"notes",
			"notes",
		]);
		expect(model.apps.map((e) => e.app.id)).toEqual(["notes"]);
	});

	it("appends running apps that are not pinned, in the order they were opened", () => {
		let s = createInitialState(area);
		s = open(s, "list");
		s = open(s, "counter");
		const model = buildDockModel(s, apps, ["notes"]);
		expect(model.apps.map((e) => [e.app.id, e.pinned])).toEqual([
			["notes", true],
			["list", false],
			["counter", false],
		]);
	});

	it("groups the windows of multi-instance apps and sums badges", () => {
		let s = createInitialState(area);
		s = open(s, "notes", "notes:1");
		s = open(s, "notes", "notes:2");
		s = reduce(s, { type: "setBadge", id: idOf(s, "notes:1"), badge: 2 });
		s = reduce(s, { type: "setBadge", id: idOf(s, "notes:2"), badge: 3 });
		const e = entry(s, "notes");
		expect(e.windows).toHaveLength(2);
		expect(e.badge).toBe(5);
		expect(e.focused).toBe(true);
		expect(entry(s, "counter").focused).toBe(false);
	});

	it("pins by ref: builtin:<id> and a bare id both mean the built-in app", () => {
		const model = buildDockModel(createInitialState(area), apps, [
			"builtin:list",
			"notes",
			"builtin:nope",
		]);
		expect(model.apps.map((e) => e.app.id)).toEqual(["list", "notes"]);
	});

	it("a pinned service gets its own entry holding the windows of its route; every unpinned route gets its own entry too", () => {
		const wiki: AppDef = {
			...(apps[0] as AppDef),
			id: "svc-wiki",
			ref: "svc:aaaaaaaaaaaa",
			svc: "aaaaaaaaaaaa",
		};
		const all = [...apps, wiki];
		let s = createInitialState(area);
		s = open(s, "notes", "svc:aaaaaaaaaaaa", { svc: "aaaaaaaaaaaa" });
		s = open(s, "notes", "svc:bbbbbbbbbbbb", { svc: "bbbbbbbbbbbb" });
		const pinned = buildDockModel(s, all, ["svc:aaaaaaaaaaaa"]);
		expect(pinned.apps.map((e) => [e.app.id, e.windows.length])).toEqual([
			["svc-wiki", 1],
			["svc:bbbbbbbbbbbb", 1],
		]);
		// Unpinned: one entry per route (native UI B1.3), not one generic entry holding both windows.
		const unpinned = buildDockModel(s, all, []);
		expect(unpinned.apps.map((e) => [e.app.id, e.windows.length])).toEqual([
			["svc:aaaaaaaaaaaa", 1],
			["svc:bbbbbbbbbbbb", 1],
		]);
	});

	describe("a web app window is its own Dock entry (native UI B1.3)", () => {
		const service: AppDef = {
			...(apps[0] as AppDef),
			id: "service",
			title: "Web apps",
			hidden: true,
		};
		const all = [...apps, service];
		const webWindow = (
			state: DesktopState,
			routeId: string,
			title: string,
		): DesktopState =>
			open(state, "service", `svc:${routeId}`, { svc: routeId, title });

		it("two unpinned web apps are two entries with their own titles, refs and icons, and no 'Web apps' entry", () => {
			let s = createInitialState(area);
			s = webWindow(s, "aaaaaaaaaaaa", "Wiki");
			s = webWindow(s, "bbbbbbbbbbbb", "Grafana");
			const model = buildDockModel(s, all, [], {}, (svc) =>
				svc === "aaaaaaaaaaaa" ? "/icons/wiki.png" : undefined,
			);
			expect(model.apps.map((e) => e.app.title)).toEqual(["Wiki", "Grafana"]);
			expect(model.apps.map((e) => e.app.id)).toEqual([
				"svc:aaaaaaaaaaaa",
				"svc:bbbbbbbbbbbb",
			]);
			expect(model.apps.map((e) => e.app.ref)).toEqual([
				"svc:aaaaaaaaaaaa",
				"svc:bbbbbbbbbbbb",
			]);
			expect(model.apps.map((e) => e.app.iconUrl)).toEqual([
				"/icons/wiki.png",
				undefined,
			]);
			expect(model.apps.every((e) => !e.pinned && !e.app.hidden)).toBe(true);
			expect(model.apps.some((e) => e.app.id === "service")).toBe(false);
			expect(model.apps.every((e) => e.windows.length === 1)).toBe(true);
		});

		it("pinning one keeps its slot, its own definition and its running windows", () => {
			const wiki: AppDef = {
				...service,
				id: "svc:aaaaaaaaaaaa",
				ref: "svc:aaaaaaaaaaaa",
				svc: "aaaaaaaaaaaa",
				title: "Wiki",
				hidden: false,
			};
			let s = createInitialState(area);
			s = webWindow(s, "bbbbbbbbbbbb", "Grafana");
			s = webWindow(s, "aaaaaaaaaaaa", "Wiki");
			const model = buildDockModel(s, [...all, wiki], ["svc:aaaaaaaaaaaa"]);
			expect(
				model.apps.map((e) => [e.app.title, e.pinned, e.windows.length]),
			).toEqual([
				["Wiki", true, 1],
				["Grafana", false, 1],
			]);
		});

		it("minimized windows stay listed and the badge is the route's own", () => {
			let s = createInitialState(area);
			s = webWindow(s, "aaaaaaaaaaaa", "Wiki");
			s = reduce(s, {
				type: "setBadge",
				id: idOf(s, "svc:aaaaaaaaaaaa"),
				badge: 3,
			});
			s = reduce(s, { type: "minimize", id: idOf(s, "svc:aaaaaaaaaaaa") });
			const model = buildDockModel(s, all, []);
			expect(model.apps).toHaveLength(1);
			expect(model.apps[0]?.badge).toBe(3);
			expect(model.minimized.map((w) => w.key)).toEqual(["svc:aaaaaaaaaaaa"]);
		});

		it("without the generic service app nothing is invented", () => {
			let s = createInitialState(area);
			s = webWindow(s, "aaaaaaaaaaaa", "Wiki");
			expect(buildDockModel(s, apps, []).apps).toEqual([]);
		});
	});

	it("lists minimized windows separately", () => {
		let s = open(createInitialState(area), "notes");
		s = reduce(s, { type: "minimize", id: idOf(s, "notes") });
		const model = buildDockModel(s, apps, ["notes"]);
		expect(model.minimized.map((w) => w.key)).toEqual(["notes"]);
		// The app icon still shows the window as running.
		expect(model.apps[0]?.windows).toHaveLength(1);
	});
});

describe("dockClickAction", () => {
	it("opens an app without windows", () => {
		expect(
			dockClickAction(
				createInitialState(area),
				entry(createInitialState(area), "notes"),
			),
		).toEqual({
			type: "open",
		});
	});

	it("minimizes the only window when it is the focused one", () => {
		const s = open(createInitialState(area), "counter");
		expect(dockClickAction(s, entry(s, "counter"))).toEqual({
			type: "minimize",
			id: idOf(s, "counter"),
		});
	});

	it("focuses a window that is not in front", () => {
		let s = open(createInitialState(area), "counter");
		s = open(s, "list");
		expect(dockClickAction(s, entry(s, "counter"))).toEqual({
			type: "focus",
			id: idOf(s, "counter"),
		});
	});

	it("restores a minimized window", () => {
		let s = open(createInitialState(area), "counter");
		s = reduce(s, { type: "minimize", id: idOf(s, "counter") });
		expect(dockClickAction(s, entry(s, "counter"))).toEqual({
			type: "focus",
			id: idOf(s, "counter"),
		});
	});

	it("brings the top-most window of an app with several forward", () => {
		let s = createInitialState(area);
		s = open(s, "notes", "notes:1");
		s = open(s, "notes", "notes:2");
		s = open(s, "list");
		s = reduce(s, { type: "focus", id: idOf(s, "notes:1") });
		s = reduce(s, { type: "focus", id: idOf(s, "list") });
		expect(dockClickAction(s, entry(s, "notes"))).toEqual({
			type: "focus",
			id: idOf(s, "notes:1"),
		});
	});

	it("never minimizes when the app has several shown windows", () => {
		let s = createInitialState(area);
		s = open(s, "notes", "notes:1");
		s = open(s, "notes", "notes:2");
		expect(dockClickAction(s, entry(s, "notes")).type).toBe("focus");
	});
});

describe("magnifiedSize", () => {
	it("is the maximum under the pointer and the base far away", () => {
		expect(magnifiedSize(0, 52, 72)).toBe(72);
		expect(magnifiedSize(52 * 2.4, 52, 72)).toBe(52);
		expect(magnifiedSize(1000, 52, 72)).toBe(52);
	});

	it("falls off monotonically", () => {
		let last = 999;
		for (let d = 0; d <= 130; d += 10) {
			const size = magnifiedSize(d, 52, 72);
			expect(size).toBeLessThanOrEqual(last);
			last = size;
		}
	});
});

describe("registry stub", () => {
	it("has unique ids and a loader for each app", () => {
		const ids = apps.map((a: AppDef) => a.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(apps.every((a) => typeof a.load === "function")).toBe(true);
	});
});

describe("a page app with several windows (Files)", () => {
	const files: AppDef = {
		...(apps.find((a) => a.id === "notes") as AppDef),
		id: "files",
		title: "Files",
		single: false,
		launchHref: "/files",
		launchKey: "files",
	};

	it("every launch opens a window of its own, with an instance in its address", () => {
		const controller = testController();
		const a = openApp(controller, files);
		const b = openApp(controller, files);
		const c = openApp(controller, files, { forceNew: true });
		expect(new Set([a, b, c]).size).toBe(3);
		const wins = Object.values(controller.store.getState().windows);
		expect(new Set(wins.map((w) => w.key)).size).toBe(3);
		for (const win of wins) expect(win.href).toMatch(/^\/files\?instance=/);
	});

	it("a click on its Dock icon opens a new window even when one is open; the menu reaches the others", () => {
		const controller = testController();
		openApp(controller, files);
		const state = controller.store.getState();
		const running = buildDockModel(state, [files], ["files"])
			.apps[0] as ReturnType<typeof buildDockModel>["apps"][number];
		expect(running.windows).toHaveLength(1);
		expect(dockClickAction(state, running)).toEqual({ type: "open" });
	});
});

// The Terminal numbers its windows by these tokens, so they sort in the order the windows were made.
describe("newInstance", () => {
	it("makes a short token that sorts after every earlier one", () => {
		vi.useFakeTimers();
		try {
			const made = [1_000, 5_000_000_000, 1_900_000_000_000].map((at) => {
				vi.setSystemTime(at);
				return newInstance();
			});
			for (const token of made) expect(token).toMatch(/^w[a-z0-9]{1,15}$/);
			expect([...made].sort()).toEqual(made);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("openApp keys", () => {
	it("a new window of a numbered app never takes the key of a restored one", () => {
		const controller = testController();
		// A layout restored from storage: one window whose numbered key is ahead of the counter.
		controller.open({
			app: "notes",
			key: "notes:2",
			title: "Notes",
			single: false,
		});
		const notes = apps.find((a) => a.id === "notes") as AppDef;
		openApp(controller, notes, { forceNew: true });
		const keys = Object.values(controller.store.getState().windows).map(
			(w) => w.key,
		);
		expect(keys).toHaveLength(2);
		expect(new Set(keys).size).toBe(2);
	});
});

describe("openApp: the Browser is one window", () => {
	const browser: AppDef = {
		...(apps.find((a) => a.id === "counter") as AppDef),
		id: "browser",
		title: "Browser",
		single: true,
	};

	it("a second launch focuses the one window and asks it for a new tab; the first launch asks for nothing", () => {
		const controller = testController();
		const asked: number[] = [];
		const stop = onBrowserTabRequest(() => asked.push(1));
		const first = openApp(controller, browser);
		expect(asked).toHaveLength(0);
		const second = openApp(controller, browser);
		expect(second).toBe(first);
		expect(Object.values(controller.store.getState().windows)).toHaveLength(1);
		expect(asked).toHaveLength(1);
		stop();
	});

	it("the launch of another single app asks the Browser for nothing", () => {
		const controller = testController();
		const asked: number[] = [];
		const stop = onBrowserTabRequest(() => asked.push(1));
		const counter = apps.find((a) => a.id === "counter") as AppDef;
		openApp(controller, counter);
		openApp(controller, counter);
		expect(asked).toHaveLength(0);
		stop();
	});
});

describe("refOfWindow", () => {
	it("is the ref of the app a window belongs to", () => {
		const s = open(createInitialState(area), "counter");
		const win = Object.values(s.windows)[0] as Win;
		expect(refOfWindow(win, apps)).toBe("builtin:counter");
	});

	it("is the service's ref for a window of a gateway route, pinned or not", () => {
		const s = open(createInitialState(area), "notes", "svc:aaaaaaaaaaaa", {
			svc: "aaaaaaaaaaaa",
		});
		const win = Object.values(s.windows)[0] as Win;
		const wiki: AppDef = {
			...(apps[0] as AppDef),
			id: "svc-wiki",
			ref: "svc:aaaaaaaaaaaa",
			svc: "aaaaaaaaaaaa",
		};
		expect(refOfWindow(win, [...apps, wiki])).toBe("svc:aaaaaaaaaaaa");
		expect(refOfWindow(win, apps)).toBe("svc:aaaaaaaaaaaa");
	});

	it("is null for a window whose app is not known", () => {
		const s = open(createInitialState(area), "gone");
		expect(refOfWindow(Object.values(s.windows)[0] as Win, apps)).toBeNull();
	});
});

describe("the Dock across desktops", () => {
	/** Notes on desktop 2 (not shown), Counter here. */
	const spread = () => {
		let s = open(createInitialState(area), "notes");
		s = open(s, "counter");
		s = reduce(s, {
			type: "moveToDesk",
			ids: [idOf(s, "notes")],
			desk: "new",
		});
		return s;
	};

	it("says which desktop an app is on when none of its windows is here", () => {
		const s = spread();
		expect([entry(s, "notes").away, entry(s, "notes").here]).toEqual([2, []]);
		expect(entry(s, "counter").away).toBeNull();
		expect(entry(s, "list").away).toBeNull();
	});

	it("goes to a window elsewhere instead of opening or minimizing", () => {
		const s = spread();
		expect(dockClickAction(s, entry(s, "notes"))).toEqual({
			type: "focus",
			id: idOf(s, "notes"),
		});
		// The one here has the focus: a click minimizes it, windows elsewhere do not count.
		const two = open(s, "counter", "counter:2");
		const moved = reduce(two, {
			type: "moveToDesk",
			ids: [idOf(two, "counter:2")],
			desk: two.desks[1] as number,
		});
		expect(dockClickAction(moved, entry(moved, "counter"))).toEqual({
			type: "minimize",
			id: idOf(moved, "counter"),
		});
	});

	it("opens a window of an app that opens one per click only where it has one already", () => {
		const files: AppDef = {
			...(apps[0] as AppDef),
			id: "files",
			single: false,
			launchHref: "/files",
		};
		let s = open(createInitialState(area), "files", "files:1");
		const found = () => {
			const e = buildDockModel(s, [files], ["files"]).apps[0];
			if (!e) throw new Error("no entry");
			return e;
		};
		expect(dockClickAction(s, found()).type).toBe("open");
		s = reduce(s, {
			type: "moveToDesk",
			ids: [idOf(s, "files:1")],
			desk: "new",
		});
		expect(dockClickAction(s, found())).toEqual({
			type: "focus",
			id: idOf(s, "files:1"),
		});
	});
});
