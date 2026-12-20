import type { DiskNode } from "@neo/shared";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { entriesOf } from "./model";
import { Sunburst } from "./Sunburst";
import { Treemap } from "./Treemap";

const described = vi.hoisted(() => ({ count: 0 }));
vi.mock("./ChartCard", async (importOriginal) => {
	const real = await importOriginal<typeof import("./ChartCard")>();
	return {
		...real,
		describeNode: (...args: Parameters<typeof real.describeNode>) => {
			described.count += 1;
			return real.describeNode(...args);
		},
	};
});

const file = (name: string, disk: number): DiskNode => ({
	name,
	disk,
	size: disk,
	dir: false,
});
const dir = (name: string, disk: number, children: DiskNode[]): DiskNode => ({
	name,
	disk,
	size: disk,
	dir: true,
	children,
});
const ROOT = dir("/", 1000, [
	dir("a", 600, [file("a1", 300), file("a2", 300)]),
	dir("b", 300, [file("b1", 300)]),
	file("c", 100),
]);

describe("the charts when the pointer moves (review m-10)", () => {
	it("the treemap's cells are not drawn again, and no card text is worked out again, on every pointer move", () => {
		render(
			<Treemap
				node={ROOT}
				path="/"
				entries={entriesOf(ROOT, "/", undefined)}
				rootDisk={1000}
				owners={undefined}
				summary="Treemap of /"
				onOpen={() => {}}
			/>,
		);
		const cell = screen
			.getByRole("img", { name: "Treemap of /" })
			.querySelector('[data-path="/a"]') as HTMLElement;
		fireEvent.pointerEnter(cell, { clientX: 10, clientY: 10 });
		const afterEnter = described.count;
		for (let i = 0; i < 20; i++)
			fireEvent.pointerMove(cell, { clientX: 10 + i, clientY: 10 + i });
		expect(screen.getByRole("tooltip")).toBeTruthy();
		expect(described.count).toBe(afterEnter);
	});

	it("the same for the sunburst", () => {
		render(
			<Sunburst
				node={ROOT}
				path="/"
				summary="Sunburst of /"
				onOpen={() => {}}
				rootDisk={1000}
				owners={undefined}
			/>,
		);
		const arc = screen
			.getByRole("img", { name: "Sunburst of /" })
			.querySelector('[data-path="/a"]') as Element;
		act(() => {
			fireEvent.pointerEnter(arc, { clientX: 10, clientY: 10 });
		});
		const afterEnter = described.count;
		for (let i = 0; i < 20; i++)
			fireEvent.pointerMove(arc, { clientX: 10 + i, clientY: 10 + i });
		expect(described.count).toBe(afterEnter);
	});
});
