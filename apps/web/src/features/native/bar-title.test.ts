import { describe, expect, it } from "vitest";
import { BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import { titleOf } from "@/pages";
import { APP_NAVS } from "./app-navs";
import { barTitle } from "./bar-title";

describe("barTitle (P-92)", () => {
	it("names the app while the large title is on screen", () => {
		expect(barTitle({ screen: "Space", app: "Disk", largeShown: true })).toBe(
			"Disk",
		);
	});

	it("carries the screen's title once the large title has scrolled away, and on a detail screen", () => {
		expect(barTitle({ screen: "Space", app: "Disk", largeShown: false })).toBe(
			"Space",
		);
	});

	it("is never blank: the other one stands in when one is missing", () => {
		expect(barTitle({ screen: "", app: "Disk", largeShown: false })).toBe(
			"Disk",
		);
		expect(barTitle({ screen: "Space", app: "", largeShown: true })).toBe(
			"Space",
		);
	});

	it("gives every native app a title for its start screen, with the large title shown or not", () => {
		for (const app of BUILTIN_APPS.filter((a) => a.launchHref)) {
			expect(APP_NAVS[app.id as keyof typeof APP_NAVS], app.id).toBeDefined();
			const screen = titleOf(app.launchHref as string) ?? "";
			for (const largeShown of [true, false])
				expect(
					barTitle({ screen, app: app.title, largeShown }).length,
					`${app.id} ${largeShown}`,
				).toBeGreaterThan(0);
		}
	});
});
