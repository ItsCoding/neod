import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { PillTabs } from "./PillTabs";

const TABS = [
	{ id: "stacks", label: "Stacks", href: "/docker", count: 7 },
	{ id: "containers", label: "Containers", href: "/docker/containers" },
	{ id: "images", label: "Images", href: "/docker/images" },
];

describe("PillTabs", () => {
	it("draws the icon of a root before its label and the attention dot after it", () => {
		render(
			<PillTabs
				label="Docker sections"
				tabs={[
					{ id: "stacks", label: "Stacks", href: "/docker", icon: "layers" },
					{
						id: "images",
						label: "Images",
						href: "/docker/images",
						icon: "package",
						dot: true,
					},
				]}
				pathname="/docker"
				onNavigate={vi.fn()}
			/>,
		);
		// The dot says why in words (M11), as the sidebar rows do; a tab without one has no extra words.
		const images = screen.getByRole("link", {
			name: /Images.?Needs attention/,
		});
		expect(images.firstElementChild?.tagName.toLowerCase()).toBe("svg");
		expect(images.querySelector(".nx-pill-dot")).not.toBeNull();
		expect(
			screen
				.getByRole("link", { name: "Stacks" })
				.querySelector(".nx-pill-dot"),
		).toBeNull();
	});

	it("names the reason of the dot when the tab gives one", () => {
		render(
			<PillTabs
				label="Maintenance sections"
				tabs={[
					{
						id: "updates",
						label: "Updates",
						href: "/maintenance",
						dot: true,
						dotLabel: "2 security updates waiting",
					},
				]}
				pathname="/maintenance"
				onNavigate={vi.fn()}
			/>,
		);
		expect(
			screen.getByRole("link", { name: /Updates.?2 security updates waiting/ }),
		).toBeTruthy();
	});

	it("marks the tab of the current path", () => {
		render(
			<PillTabs
				label="Docker sections"
				tabs={TABS}
				pathname="/docker/containers"
				onNavigate={vi.fn()}
			/>,
		);
		expect(
			screen
				.getByRole("link", { name: "Containers" })
				.getAttribute("aria-current"),
		).toBe("page");
		expect(
			screen.getByRole("link", { name: /Stacks/ }).getAttribute("aria-current"),
		).toBeNull();
	});

	it("takes the longest matching path (a detail screen keeps its section)", () => {
		render(
			<PillTabs
				label="Docker sections"
				tabs={TABS}
				pathname="/docker/images/blog"
				onNavigate={vi.fn()}
			/>,
		);
		expect(
			screen.getByRole("link", { name: "Images" }).getAttribute("aria-current"),
		).toBe("page");
	});

	it("a click navigates through the app's router, not the browser", async () => {
		const onNavigate = vi.fn();
		render(
			<PillTabs
				label="Docker sections"
				tabs={TABS}
				pathname="/docker"
				onNavigate={onNavigate}
			/>,
		);
		await userEvent.click(screen.getByRole("link", { name: "Images" }));
		expect(onNavigate).toHaveBeenCalledWith("/docker/images");
	});

	/**
	 * A strip 390 px wide at the left edge of the screen whose pill "Images" sits 600 px into the scrolling content and
	 * is 80 px wide: its rectangle on the screen moves left as the strip scrolls, like the real thing (G3 M-1: the
	 * pill's offsetLeft is measured from its offset parent, not from the strip, so it cannot be used to centre).
	 */
	function mockStripGeometry() {
		return vi
			.spyOn(HTMLElement.prototype, "getBoundingClientRect")
			.mockImplementation(function (this: HTMLElement) {
				const strip = this.tagName === "NAV";
				const left = strip
					? 0
					: (this.textContent === "Images" ? 600 : 0) -
						(this.closest("nav")?.scrollLeft ?? 0);
				const width = strip ? 390 : 80;
				return {
					left,
					right: left + width,
					top: 0,
					bottom: 40,
					width,
					height: 40,
					x: left,
					y: 0,
					toJSON: () => ({}),
				};
			});
	}

	it("scrolls the strip so the current tab is in view (Activity has eight, the seventh starts out of sight)", () => {
		const geometry = mockStripGeometry();
		try {
			render(
				<PillTabs
					label="Docker sections"
					tabs={TABS}
					pathname="/docker/images"
					onNavigate={vi.fn()}
				/>,
			);
			const strip = screen.getByRole("navigation", {
				name: "Docker sections",
			});
			// centred: 600 + 40 - 195
			expect(strip.scrollLeft).toBe(445);
		} finally {
			geometry.mockRestore();
		}
	});

	it("centres the pill again when the strip is already scrolled (the second change, not only the first)", () => {
		const geometry = mockStripGeometry();
		try {
			const props = {
				label: "Docker sections",
				tabs: TABS,
				onNavigate: vi.fn(),
			};
			const { rerender } = render(
				<PillTabs {...props} pathname="/docker/containers" />,
			);
			const strip = screen.getByRole("navigation", {
				name: "Docker sections",
			});
			strip.scrollLeft = 200;
			rerender(<PillTabs {...props} pathname="/docker/images" />);
			// the pill is at 400 on the screen now: scroll by 400 + 40 - 195 more
			expect(strip.scrollLeft).toBe(445);
		} finally {
			geometry.mockRestore();
		}
	});

	it("is a navigation landmark named for the app, and shows counts", () => {
		render(
			<PillTabs
				label="Docker sections"
				tabs={TABS}
				pathname="/docker"
				onNavigate={vi.fn()}
			/>,
		);
		expect(
			screen.getByRole("navigation", { name: "Docker sections" }),
		).toBeTruthy();
		expect(screen.getByText("7")).toBeTruthy();
	});
});
