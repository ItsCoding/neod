// A long table draws only the rows near the ones on the screen; the keyboard and a screen reader reach all of them.
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DbTable } from "./DbTable";
import { fakeEntry } from "./fake-db-api";

const rows = Array.from({ length: 1000 }, (_, i) =>
	fakeEntry(`E ${i + 1}`, {}, String(i).padStart(5, "0")),
);
const columns = [
	{ id: "title", name: "Name", type: "text", isTitle: true, width: 200 },
];

function mount(kept: string[] = []) {
	const nothing = vi.fn();
	render(
		<div className="db-scroll">
			<DbTable
				addColumn={null}
				addRow={null}
				columns={columns}
				context={{
					schema: { titleName: "Name", columns: [], views: [], roles: {} },
					today: "2026-12-24",
					timeZone: "UTC",
					pageTitle: () => undefined,
				}}
				foot={{}}
				keep={kept}
				name="Long"
				onClear={nothing}
				onColumn={nothing}
				onEdit={nothing}
				onOpen={nothing}
				onToggle={nothing}
				onWidth={nothing}
				readOnly={false}
				rows={rows}
				total={10_000}
			/>
		</div>,
	);
	return screen.getByRole("grid");
}

const drawn = (grid: HTMLElement) =>
	within(grid).getAllByRole("row", { name: /E / });

describe("a long table", () => {
	it("draws a part of the rows and says how many there are", () => {
		const grid = mount();
		expect(drawn(grid).length).toBeLessThan(100);
		expect(grid.getAttribute("aria-rowcount")).toBe("10001");
		expect(drawn(grid)[0]?.getAttribute("aria-rowindex")).toBe("2");
	});

	it("draws what is kept, wherever it is", () => {
		const grid = mount([rows[800]?.id as string]);
		const row = within(grid).getByText("E 801").closest("tr");
		expect(row?.getAttribute("aria-rowindex")).toBe("802");
	});

	it("reaches the last and the first cell by keys", async () => {
		const grid = mount();
		(within(grid).getByText("E 1").closest("td") as HTMLElement).focus();
		await userEvent.keyboard("{Control>}{End}{/Control}");
		expect(document.activeElement?.textContent).toContain("E 1000");
		await userEvent.keyboard("{ArrowUp}");
		expect(document.activeElement?.textContent).toContain("E 999");
		await userEvent.keyboard("{Control>}{Home}{/Control}");
		expect(document.activeElement?.textContent).toBe("E 1");
	});
});
