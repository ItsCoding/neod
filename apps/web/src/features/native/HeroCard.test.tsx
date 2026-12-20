import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { mockViewport } from "@/test/media";
import { type AppHost, AppHostContext } from "./app-host";
import { HeroCard } from "./HeroCard";

const phoneHost: AppHost = {
	kind: "phone",
	app: "machines",
	wide: false,
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
};

describe("HeroCard", () => {
	it("shows the tile, the title as the page's h1, the badges and the sub line", () => {
		render(
			<HeroCard
				tile={<span data-testid="tile">os</span>}
				title="dev-debian-01"
				badges={<span>Running</span>}
				sub="Debian 13 · 4 vCPU"
			/>,
		);
		expect(
			screen.getByRole("heading", { level: 1, name: "dev-debian-01" }),
		).toBeTruthy();
		expect(screen.getByTestId("tile")).toBeTruthy();
		expect(screen.getByText("Running")).toBeTruthy();
		expect(screen.getByText("Debian 13 · 4 vCPU")).toBeTruthy();
	});

	it("lists the facts as dt/dd pairs of one description list", () => {
		const { container } = render(
			<HeroCard
				tile="t"
				title="x"
				facts={[
					{ label: "Uptime", value: "6 d 2 h" },
					{ label: "Autostart", value: <b>on</b> },
				]}
			/>,
		);
		const dl = container.querySelector("dl");
		expect(dl).not.toBeNull();
		expect(
			[...(dl?.querySelectorAll("dt") ?? [])].map((d) => d.textContent),
		).toEqual(["Uptime", "Autostart"]);
		expect(
			[...(dl?.querySelectorAll("dd") ?? [])].map((d) => d.textContent),
		).toEqual(["6 d 2 h", "on"]);
	});

	it("has no facts list without facts", () => {
		const { container } = render(<HeroCard tile="t" title="x" />);
		expect(container.querySelector("dl")).toBeNull();
	});

	it("the back link goes to its href through the router's navigation, not a page load", async () => {
		render(
			<HeroCard
				back={{ label: "Machines", href: "/machines" }}
				tile="t"
				title="x"
			/>,
		);
		const link = screen.getByRole("link", { name: /Machines/ });
		expect(link.getAttribute("href")).toBe("/machines");
		let prevented = false;
		const last = (e: Event) => {
			prevented = e.defaultPrevented;
			e.preventDefault();
		};
		document.addEventListener("click", last);
		fireEvent.click(link);
		document.removeEventListener("click", last);
		expect(prevented).toBe(true);
	});

	it("hides the back link under a phone host: the navigation bar has it", () => {
		render(
			<AppHostContext.Provider value={phoneHost}>
				<HeroCard
					back={{ label: "Machines", href: "/machines" }}
					tile="t"
					title="x"
				/>
			</AppHostContext.Provider>,
		);
		expect(screen.queryByRole("link", { name: /Machines/ })).toBeNull();
	});

	it("keeps the back link under a window host", () => {
		render(
			<AppHostContext.Provider value={{ ...phoneHost, kind: "window" }}>
				<HeroCard
					back={{ label: "Machines", href: "/machines" }}
					tile="t"
					title="x"
				/>
			</AppHostContext.Provider>,
		);
		expect(screen.getByRole("link", { name: /Machines/ })).toBeTruthy();
	});

	it("renders the actions as given", () => {
		render(
			<HeroCard
				tile="t"
				title="x"
				actions={<Button variant="primary">Console</Button>}
			/>,
		);
		expect(screen.getByRole("button", { name: "Console" })).toBeTruthy();
	});

	it("More actions opens a menu with the items, and an item runs its handler", async () => {
		mockViewport(true);
		const onSelect = vi.fn();
		render(
			<HeroCard
				tile="t"
				title="x"
				more={[
					{ label: "Clone", onSelect },
					{ divider: true },
					{ label: "Delete", danger: true },
				]}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "More actions" }));
		const menu = await screen.findByRole("menu");
		expect(within(menu).getByRole("menuitem", { name: "Delete" })).toBeTruthy();
		await userEvent.click(
			within(menu).getByRole("menuitem", { name: "Clone" }),
		);
		expect(onSelect).toHaveBeenCalledTimes(1);
	});

	it("names the More button after the thing when the screen says so (G2 A1 M-1)", () => {
		render(
			<HeroCard
				tile="t"
				title="web01"
				more={[{ label: "Clone" }]}
				moreLabel="More actions for web01"
			/>,
		);
		expect(
			screen.getByRole("button", { name: "More actions for web01" }),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
	});

	it("has no More button without more items", () => {
		render(<HeroCard tile="t" title="x" more={[]} />);
		expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
	});

	it("renders children below the title row, above the facts", () => {
		const { container } = render(
			<HeroCard tile="t" title="x" facts={[{ label: "A", value: "1" }]}>
				<p data-testid="extra">chips</p>
			</HeroCard>,
		);
		const extra = screen.getByTestId("extra");
		const dl = container.querySelector("dl") as HTMLElement;
		expect(
			extra.compareDocumentPosition(dl) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});
});
