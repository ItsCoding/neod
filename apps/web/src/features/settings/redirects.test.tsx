import { describe, expect, it } from "vitest";
import { settingsPages } from "./pages";

/** The old addresses of Settings: the rows stay in the page table and render a redirect to the page that holds the part now. */
function redirectOf(path: string) {
	const row = settingsPages.find((p) => p.path === path);
	expect(row, path).toBeDefined();
	const el = row?.render({ params: {}, search: {} }) as {
		props: { to: string; replace: boolean };
	};
	return { row, props: el.props };
}

describe("the old Settings addresses", () => {
	it("/settings/connectivity goes to Network > Automation, in the Network window", () => {
		const { row, props } = redirectOf("/settings/connectivity");
		expect(props).toMatchObject({ to: "/network/automation", replace: true });
		expect(row?.app).toBe("network");
		expect(row?.windowKey({}, {})).toBe("network");
	});

	it("/settings/desktop goes to /settings/appearance, in the Settings window", () => {
		const { row, props } = redirectOf("/settings/desktop");
		expect(props).toMatchObject({ to: "/settings/appearance", replace: true });
		expect(row?.app).toBe("settings");
		expect(row?.windowKey({}, {})).toBe("settings");
	});

	it("/settings/appearance is the page itself, not a redirect", () => {
		const row = settingsPages.find((p) => p.path === "/settings/appearance");
		expect(row?.app).toBe("settings");
		const el = row?.render({ params: {}, search: {} }) as {
			type: { name?: string };
		};
		expect(el.type.name).toBe("DesktopSettingsPage");
	});
});
