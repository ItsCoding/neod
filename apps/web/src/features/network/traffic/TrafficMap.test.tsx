import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { mockViewport } from "@/test/media";
import { DEFAULT_FILTERS } from "./filters";
import { result } from "./fixtures";
import { TrafficMap } from "./TrafficMap";

const diagram = result().diagram;

beforeEach(() => mockViewport(true));

function map(over: Partial<Parameters<typeof TrafficMap>[0]> = {}) {
	const onFilter = vi.fn();
	const view = render(
		<TrafficMap
			diagram={diagram}
			filters={DEFAULT_FILTERS}
			onFilter={onFilter}
			phone={false}
			bytesOff={false}
			{...over}
		/>,
	);
	return { ...view, onFilter };
}

describe("TrafficMap", () => {
	it("draws the three columns with their names and sizes", () => {
		const { container } = map();
		const svg = container.querySelector("svg") as SVGElement;
		expect(within(svg as never).getByText("Comes in from")).toBeTruthy();
		expect(within(svg as never).getByText("Owner")).toBeTruthy();
		expect(within(svg as never).getByText("Goes out to")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: /^immich, .* filter by this owner$/ }),
		).toBeTruthy();
		expect(
			screen.getByRole("button", {
				name: /^GitHub, Inc\., .* filter by this group$/,
			}),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: /^LAN, .* filter by who came in$/ }),
		).toBeTruthy();
		expect(container.querySelectorAll(".nf-sk-link")).toHaveLength(5);
		// 400 MB of immich traffic, in words
		expect(
			screen.getByRole("button", { name: /^immich, 400 MB/ }),
		).toBeTruthy();
	});

	it("clicking an owner filters by it, a source by who came in, a group by where it went", async () => {
		const user = userEvent.setup();
		const { onFilter } = map();
		await user.click(screen.getByRole("button", { name: /^immich,/ }));
		expect(onFilter).toHaveBeenLastCalledWith({ owners: ["stack:immich"] });
		await user.click(screen.getByRole("button", { name: /^Tunnel,/ }));
		expect(onFilter).toHaveBeenLastCalledWith({
			dir: "in",
			scopes: ["tunnel"],
		});
		await user.click(screen.getByRole("button", { name: /^Fastly,/ }));
		expect(onFilter).toHaveBeenLastCalledWith({
			org: "Fastly",
			country: "",
			dir: "out",
		});
	});

	it("is operable with the keyboard: a node takes Enter and Space", async () => {
		const user = userEvent.setup();
		const { onFilter } = map();
		screen.getByRole("button", { name: /^caddy,/ }).focus();
		await user.keyboard("{Enter}");
		expect(onFilter).toHaveBeenLastCalledWith({ owners: ["unit:caddy"] });
		await user.keyboard(" ");
		expect(onFilter).toHaveBeenCalledTimes(2);
	});

	it("marks the selected owner", () => {
		map({ filters: { ...DEFAULT_FILTERS, owners: ["unit:caddy"] } });
		expect(
			screen
				.getByRole("button", { name: /^caddy,/ })
				.getAttribute("aria-pressed"),
		).toBe("true");
		expect(
			screen
				.getByRole("button", { name: /^immich,/ })
				.getAttribute("aria-pressed"),
		).toBe("false");
	});

	it("hovering a path lights it and its ends and shows its numbers; leaving clears it", () => {
		const { container } = map();
		const links = [...container.querySelectorAll(".nf-sk-link")];
		fireEvent.mouseEnter(links[0] as Element, { clientX: 100, clientY: 100 });
		expect(container.querySelector("svg.hl")).toBeTruthy();
		expect(container.querySelectorAll(".nf-sk-link.on")).toHaveLength(1);
		expect(container.querySelectorAll(".nf-sk-node.on")).toHaveLength(2);
		const tip = container.querySelector(".nf-dtip") as HTMLElement;
		expect(tip.textContent).toMatch(/→/);
		expect(tip.textContent).toMatch(/In: they contact us|Out: we contact them/);
		fireEvent.mouseLeave(links[0] as Element);
		expect(container.querySelector("svg.hl")).toBeNull();
		expect(container.querySelector(".nf-dtip")).toBeNull();
	});

	it("hovering an owner lights every path through it and says what a click does", () => {
		const { container } = map();
		fireEvent.mouseEnter(screen.getByRole("button", { name: /^immich,/ }));
		expect(container.querySelectorAll(".nf-sk-link.on")).toHaveLength(3);
		expect(container.querySelector(".nf-dtip")?.textContent).toContain(
			"Click to filter by this owner",
		);
	});

	it("says what it cannot draw", () => {
		const { rerender } = render(
			<TrafficMap
				diagram={{ nodes: [], links: [] }}
				filters={DEFAULT_FILTERS}
				onFilter={() => {}}
				phone={false}
				bytesOff
			/>,
		);
		expect(screen.getByText(/the kernel is not counting them/)).toBeTruthy();
		rerender(
			<TrafficMap
				diagram={{ nodes: [], links: [] }}
				filters={DEFAULT_FILTERS}
				onFilter={() => {}}
				phone={false}
				bytesOff={false}
			/>,
		);
		expect(screen.getByText("Nothing matches these filters.")).toBeTruthy();
	});

	it("has no accessibility violations", async () => {
		const { container } = map();
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("TrafficMap on a phone", () => {
	beforeEach(() => mockViewport(false));

	it("shows one pair of bars per owner and a tap filters by the owner", async () => {
		const user = userEvent.setup();
		const { container, onFilter } = map({ phone: true });
		expect(container.querySelector("svg[role=group]")).toBeNull();
		const buttons = container.querySelectorAll(".nf-dv-r");
		expect(buttons).toHaveLength(3);
		expect(buttons[0]?.textContent).toContain("immich");
		expect(buttons[0]?.textContent).toContain(
			"Out to Cloudflare, Inc., GitHub, Inc.",
		);
		await user.click(buttons[0] as Element);
		expect(onFilter).toHaveBeenLastCalledWith({ owners: ["stack:immich"] });
		expect((await axe(container)).violations).toEqual([]);
	});
});
