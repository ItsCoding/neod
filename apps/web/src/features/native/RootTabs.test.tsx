import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AppNav } from "./app-navs";
import { RootTabs } from "./RootTabs";

const FEATURES: { current: string[] | undefined } = {
	current: ["activity"],
};
vi.mock("@/lib/features", () => ({ useFeatures: () => FEATURES.current }));
vi.mock("@/components/shell/nav", () => ({
	useGo: () => vi.fn(),
	isPlainClick: () => true,
}));

const nav: AppNav = {
	app: "network",
	native: true,
	roots: [
		{ id: "overview", label: "Overview", href: "/network", icon: "dashboard" },
		{
			id: "devices",
			label: "Devices",
			href: "/network/devices",
			icon: "monitor-smartphone",
		},
		{
			id: "speed",
			label: "Speed",
			href: "/network/speed",
			icon: "gauge",
			feature: "activity",
		},
	],
	useCounts: () => ({ devices: 3 }),
};

describe("RootTabs", () => {
	it("is one tablist named after the app, with an icon on every tab and the sidebar's count", () => {
		FEATURES.current = ["activity"];
		render(<RootTabs nav={nav} current="devices" />);
		const list = screen.getByRole("tablist", { name: "Network sections" });
		const tabs = within(list).getAllByRole("tab");
		expect(tabs.map((t) => t.textContent)).toEqual([
			"Overview",
			"Devices3",
			"Speed",
		]);
		for (const tab of tabs) expect(tab.querySelector("svg.i")).not.toBeNull();
		expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
	});

	it("leaves out a root whose feature is off", () => {
		FEATURES.current = [];
		render(<RootTabs nav={nav} current="overview" />);
		expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
			"Overview",
			"Devices3",
		]);
	});

	it("shows an attention dot on the roots that ask for it", () => {
		FEATURES.current = ["activity"];
		const { container } = render(
			<RootTabs nav={nav} current="overview" dots={{ speed: true }} />,
		);
		expect(container.querySelectorAll(".tab-dot")).toHaveLength(1);
	});
});
