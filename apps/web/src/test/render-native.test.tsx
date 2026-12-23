import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderNative } from "./render-native";

// Machines is a native app with a live sidebar, so it reads the machine list and the host capacity.
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: async () => [] },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			capacity: { query: async () => new Promise(() => {}) },
		},
		// the sidebar names the box of a machine once a second box exists
		boxes: {
			list: { query: async () => [] },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));
vi.mock("@/features/machines/MachinesPage", () => ({
	MachinesPage: () => <p>machines page</p>,
}));
vi.mock("@/features/home/HomePage", () => ({
	HomePage: () => <p>overview page</p>,
}));

describe("renderNative", () => {
	it("a phone renders the requested app full screen, with the dock", async () => {
		renderNative("/machines", { device: "phone" });
		expect(await screen.findByText("machines page")).toBeTruthy();
		expect(
			document.querySelector('[data-app-frame="machines"]'),
		).not.toBeNull();
		expect(screen.getByTestId("phone-shell")).toBeTruthy();
		expect(screen.getByRole("navigation", { name: "Dock" })).toBeTruthy();
	});

	it("a desktop renders the requested app in its window", async () => {
		renderNative("/machines", { device: "desktop" });
		expect(await screen.findByText("machines page")).toBeTruthy();
		const win = await screen.findByRole("region", { name: "Machines" });
		expect(win.querySelector('[data-app-frame="machines"]')).not.toBeNull();
		expect(screen.queryByTestId("phone-shell")).toBeNull();
	});

	it("the width decides how many apps the phone dock shows", async () => {
		renderNative("/home", { device: "phone", width: 600 });
		await screen.findByText("overview page");
		const dock = screen.getByRole("navigation", { name: "Dock" });
		// 600 px: 5 app slots and All apps
		expect(within(dock).getAllByRole("button")).toHaveLength(6);
	});

	it("takes the features of the host: an app of a feature that is off is not in the dock", async () => {
		renderNative("/home", { device: "phone", features: ["home", "machines"] });
		await screen.findByText("overview page");
		const dock = screen.getByRole("navigation", { name: "Dock" });
		const names = within(dock)
			.getAllByRole("button")
			.map((b) => b.textContent);
		// the Disk app is on every host, so it is in the dock whatever the features (the dock's fourth pin is Settings, which is off)
		// (and Drop, the next app in the list, takes the slot that is left)
		expect(names).toEqual(["Overview", "Machines", "Disk", "Drop", "All apps"]);
	});

	it("a phone starts clean: no dock settings from an earlier test", async () => {
		renderNative("/home", { device: "phone" });
		await screen.findByText("overview page");
		expect(
			within(screen.getByRole("navigation", { name: "Dock" })).getAllByRole(
				"button",
			),
		).toHaveLength(5);
	});
});
