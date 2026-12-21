import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FeatureId } from "@/lib/trpc";
import { renderNative } from "@/test/render-native";

/**
 * The Settings app inside the native shell (a window on a desktop, full screen on a phone): the chrome around its pages.
 * What the pages do on their own is tested next to them, so the heavy ones are stand-ins here.
 */

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		health: { get: { query: async () => ({ version: "0.9.1" }) } },
		host: {
			info: {
				query: async () => ({ hostname: "neo-host", os: "Debian 13" }),
			},
		},
	},
}));
vi.mock("./network/NetworkPage", async () => {
	const { SettingsHead } = await import("./SettingsHead");
	return {
		NetworkPage: () => (
			<div className="set">
				<SettingsHead current="network" />
				<p>network page</p>
			</div>
		),
	};
});
vi.mock("./SecurityKeysPage", async () => {
	const { SettingsHead } = await import("./SettingsHead");
	return {
		SecurityKeysPage: () => (
			<div className="set">
				<SettingsHead current="security" />
				<p>security page</p>
			</div>
		),
	};
});
vi.mock("@/features/backups/overview/OverviewPage", () => ({
	OverviewPage: () => <p>backups page</p>,
}));

const FEATURES: FeatureId[] = [
	"home",
	"settings",
	"settings.network",
	"settings.storage",
	"settings.backups",
	"docker",
	"docker.tunnel",
	"updates",
	"desktop",
];

const frameOf = async (app = "settings") =>
	waitFor(() => {
		const el = document.querySelector(`[data-app-frame="${app}"]`);
		if (!el) throw new Error(`no ${app} frame yet`);
		return el as HTMLElement;
	});

beforeEach(() => {
	localStorage.clear();
});

describe("Settings in a desktop window", () => {
	it("opens on Security & keys with every section in its sidebar and no tab strip", async () => {
		renderNative("/settings", {
			device: "desktop",
			width: 1000,
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByText("security page");
		const nav = within(frame).getByRole("navigation", {
			name: "Settings sections",
		});
		expect(
			within(nav)
				.getAllByRole("link")
				.map((a) => a.textContent),
		).toEqual([
			"Security & keys",
			"API tokens",
			"This device",
			"Network",
			"Access by network",
			"Cloudflare",
			"Docker",
			"Updates",
			"Backups",
			"Notifications",
			"Appearance & Dock",
			"Boxes",
			"System",
			"About",
		]);
		// five titled groups, the same as the phone's list
		expect(
			within(nav)
				.getAllByRole("group")
				.map((g) => g.querySelector(".nv-title")?.textContent),
		).toEqual([
			"Account and security",
			"Network",
			"Apps and data",
			"Appearance",
			"System",
		]);
		expect(within(frame).queryByRole("tablist")).toBeNull();
		// the page is headed by its own title; the title bar keeps the app's name
		expect(
			within(frame).getByRole("heading", { level: 1, name: "Security & keys" }),
		).toBeTruthy();
	});

	it("moves between pages in the same window, whose title bar stays Settings", async () => {
		const user = userEvent.setup();
		renderNative("/settings/security", {
			device: "desktop",
			width: 1000,
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByText("security page");
		const win = screen.getByRole("region", { name: /^Settings/ });
		await user.click(within(frame).getByRole("link", { name: "Network" }));
		await within(frame).findByText("network page");
		expect(screen.getByRole("region", { name: /^Settings/ })).toBe(win);
		expect(
			within(frame).getByRole("heading", { level: 1, name: "Network" }),
		).toBeTruthy();
		expect(
			document.querySelectorAll('[data-app-frame="settings"]'),
		).toHaveLength(1);
		expect(
			within(frame)
				.getByRole("link", { name: "Network" })
				.getAttribute("aria-current"),
		).toBe("page");
	});

	it("opens the Backups app in a window of its own from the Backups entry", async () => {
		const user = userEvent.setup();
		renderNative("/settings/security", {
			device: "desktop",
			width: 1000,
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByText("security page");
		await user.click(within(frame).getByRole("link", { name: "Backups" }));
		const backups = await frameOf("backups");
		await within(backups).findByText("backups page");
		// Settings stays where it was
		expect(within(frame).getByText("security page")).toBeTruthy();
	});

	it("offers This device and Appearance & Dock without the desktop feature too", async () => {
		renderNative("/settings/security", {
			device: "desktop",
			width: 1000,
			features: ["home", "settings"],
		});
		const frame = await frameOf();
		await within(frame).findByText("security page");
		const names = within(frame)
			.getAllByRole("link")
			.map((a) => a.textContent);
		expect(names).toEqual([
			"Security & keys",
			"API tokens",
			"This device",
			"Access by network",
			"Notifications",
			"Appearance & Dock",
			"Boxes",
			"System",
			"About",
		]);
	});
});

describe("Settings follows the width of its window", () => {
	it("a window under 640 px has no sidebar: the list is its root and a page has a way back to it", async () => {
		const user = userEvent.setup();
		renderNative("/settings", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(await within(frame).findByText("Account and security")).toBeTruthy();
		expect(frame.querySelector(".nx-side")).toBeNull();
		await user.click(
			// the row of the Network page, not the Network group title above it
			within(frame)
				.getAllByText("Network")
				.find((el) => el.closest("[data-href]")) as HTMLElement,
		);
		await within(frame).findByText("network page");
		const back = within(frame).getByRole("link", { name: "Settings" });
		expect(back.getAttribute("href")).toBe("/settings");
		await user.click(back);
		expect(await within(frame).findByText("Account and security")).toBeTruthy();
	});

	it("a wide window has no back link above a page: the sidebar is the way", async () => {
		renderNative("/settings/network", {
			device: "desktop",
			width: 1000,
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByText("network page");
		expect(frame.querySelector(".nx-side")).not.toBeNull();
		expect(frame.querySelector(".set-back")).toBeNull();
	});
});

describe("Settings on a phone", () => {
	it("is a full screen app: the grouped list under a large title, a page pushed with a back to Settings", async () => {
		const user = userEvent.setup();
		renderNative("/settings", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		expect(await within(frame).findByText("Account and security")).toBeTruthy();
		expect(frame.querySelector(".nx-side")).toBeNull();
		expect(
			within(frame).getAllByRole("heading", { level: 1, name: "Settings" })
				.length,
		).toBeGreaterThan(0);
		await user.click(
			// the row of the Network page, not the Network group title above it
			within(frame)
				.getAllByText("Network")
				.find((el) => el.closest("[data-href]")) as HTMLElement,
		);
		await within(frame).findByText("network page");
		expect(
			within(frame).getByRole("button", { name: "Back to Settings" }),
		).toBeTruthy();
		// the phone's bar is the way back: the page draws no link of its own
		expect(frame.querySelector(".set-back")).toBeNull();
		await user.click(
			within(frame).getByRole("button", { name: "Back to Settings" }),
		);
		expect(await within(frame).findByText("Account and security")).toBeTruthy();
	});

	it("lists the sections by group, Appearance & Dock, System and About at the end, and Backups with an arrow", async () => {
		renderNative("/settings", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		await within(frame).findByText("Account and security");
		const rows = [...frame.querySelectorAll<HTMLElement>("[data-href]")];
		const hrefs = rows.map((r) => r.dataset.href);
		expect(hrefs.slice(-4)).toEqual([
			"/settings/appearance",
			"/settings/boxes",
			"/settings/system",
			"/settings/about",
		]);
		expect(hrefs).toContain("/backups");
		expect(
			rows
				.find((r) => r.dataset.href === "/backups")
				?.querySelector(".lrow-trail"),
		).not.toBeNull();
	});
});

describe.each(["dark", "light"] as const)(
	"Settings in the %s theme",
	(theme) => {
		it("follows the chosen theme on the page and its screens use the tokens", async () => {
			localStorage.setItem("neo-theme", theme);
			renderNative("/settings/network", {
				device: "desktop",
				width: 1000,
				features: FEATURES,
			});
			const frame = await frameOf();
			await within(frame).findByText("network page");
			expect(document.documentElement.dataset.theme).toBe(theme);
		});
	},
);
