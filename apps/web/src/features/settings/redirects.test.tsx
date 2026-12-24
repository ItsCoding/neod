import { describe, expect, it } from "vitest";
import { matchPage } from "@/pages";
import { settingsPages } from "./pages";
import { LEGACY_ADDRESSES, SETTINGS_SECTIONS } from "./sections";

/** The old addresses of Settings: the rows stay in the page table and render a redirect to the page that holds the part now. */
function redirectOf(path: string) {
	const row = settingsPages.find((p) => p.path === path);
	expect(row, path).toBeDefined();
	const el = row?.render({ params: {}, search: {} }) as {
		props: { to: string; hash?: string; replace: boolean };
	};
	return { row, props: el.props };
}

/** The pages that moved. Written out, not read from the table: a row that drops out of the table must fail here. */
const MOVED: [from: string, to: string, hash: string | undefined][] = [
	["/settings/security", "/settings/sign-in", undefined],
	["/settings/api-tokens", "/settings/keys", "api-tokens"],
	["/settings/network", "/settings/names", undefined],
	["/settings/system", "/settings/about", undefined],
	["/settings/desktop", "/settings/appearance", undefined],
];

describe("the old Settings addresses", () => {
	it.each(MOVED)("%s goes to %s, in the Settings window", (from, to, hash) => {
		const { row, props } = redirectOf(from);
		expect(props).toMatchObject({ to, replace: true });
		expect(props.hash).toBe(hash);
		expect(row?.app).toBe("settings");
		expect(row?.windowKey({}, {})).toBe("settings");
		// the phone's Back from the new page is the list
		expect(row?.parent?.({}, {})).toBe("/settings");
	});

	it("are all in the one table", () => {
		expect(LEGACY_ADDRESSES.map((a) => [a.from, a.to, a.hash]).sort()).toEqual(
			[...MOVED].sort(),
		);
	});

	it("lead to a live page, never to another old address", () => {
		const old = new Set(LEGACY_ADDRESSES.map((a) => a.from));
		for (const { to } of LEGACY_ADDRESSES) {
			expect(old.has(to), to).toBe(false);
			expect(matchPage(to)?.page.app, to).toBe("settings");
		}
	});

	it("are no row of the list any more", () => {
		const rows = new Set(SETTINGS_SECTIONS.map((s) => s.href));
		for (const { from } of LEGACY_ADDRESSES)
			expect(rows.has(from), from).toBe(false);
	});

	it("leave every row of the list with a page to open", () => {
		for (const { href } of SETTINGS_SECTIONS)
			expect(matchPage(href), href).not.toBeNull();
	});

	it("/settings/connectivity goes to Network > Automation, in the Network window", () => {
		const { row, props } = redirectOf("/settings/connectivity");
		expect(props).toMatchObject({ to: "/network/automation", replace: true });
		expect(row?.app).toBe("network");
		expect(row?.windowKey({}, {})).toBe("network");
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
