import { describe, expect, it } from "vitest";
import { BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import { appKeyOf } from "@/features/native/nav-model";
import { titleOf } from "@/pages";
import { terminalNav } from "./app-nav";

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
