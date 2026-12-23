import { beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import { openApp } from "@/features/desktop/dock-model";
import { openHref } from "@/features/desktop/open-href";
import type { AppDef } from "@/features/desktop/registry";
import type { DesktopController } from "@/features/desktop/store";
import { testController } from "@/features/desktop/test-utils";
import { appKeyOf, parentHref } from "@/features/native/nav-model";
import { titleOf } from "@/pages";
import { terminalNav } from "./app-nav";
import { addTab, updateTerminalWindows } from "./windows";

describe("terminalNav", () => {
	it("is a native app with a sidebar of its own and no root sections", () => {
		expect(terminalNav.native).toBe(true);
		expect(terminalNav.roots).toEqual([]);
		expect(terminalNav.useSidebar).toBeTypeOf("function");
	});

	it("keeps every screen of the Terminal in the one window of the app", () => {
		for (const href of [
			"/terminal",
			"/terminal/sessions",
			"/terminal/new?target=web01",
			"/terminal/abcde12345",
			"/terminal/abcde12345?history=true",
		]) {
			expect(appKeyOf(href, "desktop"), href).toBe("terminal");
			expect(appKeyOf(href, "phone"), href).toBe("terminal");
		}
	});

	it("names the window of every screen after the app, not after the screen", () => {
		for (const href of [
			"/terminal/sessions",
			"/terminal/new",
			"/terminal/abcde12345",
		])
			expect(titleOf(href), href).toBe("Terminal");
	});

	it("is launched at the window it lives in, so a second launch finds that window", () => {
		const app = BUILTIN_APPS.find((a) => a.id === "terminal");
		expect(app?.launchHref).toBe("/terminal/sessions");
		expect(app?.launchKey).toBe(appKeyOf(app?.launchHref ?? "", "desktop"));
	});
});

describe("several Terminal windows", () => {
	beforeEach(() => localStorage.clear());

	const apps = BUILTIN_APPS;
	const terminal = apps.find((a) => a.id === "terminal") as AppDef;
	const windows = (controller: DesktopController) => {
		const state = controller.store.getState();
		return state.order.map((id) => {
			const win = state.windows[id];
			return [win?.key, win?.href];
		});
	};

	it("keys a window by the instance its address names, on the desktop only", () => {
		expect(appKeyOf("/terminal/abcde12345?instance=w1", "desktop")).toBe(
			"terminal:w1",
		);
		expect(appKeyOf("/terminal/sessions?instance=w1", "desktop")).toBe(
			"terminal:w1",
		);
		expect(appKeyOf("/terminal/abcde12345?instance=w1", "phone")).toBe(
			"terminal",
		);
		// what is not a token makes the main window
		expect(appKeyOf("/terminal/abcde12345?instance=A-B", "desktop")).toBe(
			"terminal",
		);
	});

	it("goes up to the sessions of the same window", () => {
		expect(parentHref("/terminal/abcde12345?instance=w1")).toBe(
			"/terminal/sessions?instance=w1",
		);
		expect(parentHref("/terminal/new?instance=w1")).toBe(
			"/terminal/sessions?instance=w1",
		);
	});

	it("opens a link in the window that holds the session, else in the last focused one", () => {
		const controller = testController();
		openHref(controller, apps, "/terminal/sessions");
		openApp(controller, terminal, { forceNew: true });
		const second = windows(controller)[1]?.[0]?.slice("terminal:".length);
		updateTerminalWindows((lists) => addTab(lists, "main", "abcde12345"));

		openHref(controller, apps, "/terminal/abcde12345");
		expect(windows(controller).at(-1)).toEqual([
			"terminal",
			"/terminal/abcde12345",
		]);
		// a session nobody holds goes to the window focused last, which is now the main one
		openHref(controller, apps, "/terminal/fghij67890");
		expect(windows(controller).at(-1)).toEqual([
			"terminal",
			"/terminal/fghij67890",
		]);
		openApp(controller, terminal, { forceNew: true });
		openHref(controller, apps, "/terminal/new?target=web01");
		expect(windows(controller)).toHaveLength(3);
		expect(windows(controller).at(-1)?.[1]).not.toContain(`instance=${second}`);
		expect(windows(controller).at(-1)?.[1]).toMatch(
			/^\/terminal\/new\?instance=w[a-z0-9]+&target=web01$/,
		);
	});

	it("opens one more window from the Dock's New window", () => {
		const controller = testController();
		openApp(controller, terminal, { forceNew: true });
		openApp(controller, terminal, { forceNew: true });
		openApp(controller, terminal, { forceNew: true });
		const [first, second, third] = windows(controller);
		expect(first).toEqual(["terminal", "/terminal/sessions"]);
		expect(second?.[0]).toMatch(/^terminal:w[a-z0-9]{1,15}$/);
		expect(third?.[0]).toMatch(/^terminal:w[a-z0-9]{1,15}$/);
		expect(third?.[0]).not.toBe(second?.[0]);
	});

	it("brings the top window forward when the Terminal is launched again, and navigates nothing", () => {
		const controller = testController();
		openHref(controller, apps, "/terminal/abcde12345");
		openApp(controller, terminal, { forceNew: true });
		const before = windows(controller);
		controller.store.dispatch({ type: "focus", id: "w1" });
		openApp(controller, terminal);
		expect(windows(controller)).toEqual([before[1], before[0]]);
		// with only an instance window left, no main window is made
		controller.store.dispatch({ type: "close", id: "w1" });
		openApp(controller, terminal);
		expect(windows(controller)).toEqual([before[1]]);
	});
});
