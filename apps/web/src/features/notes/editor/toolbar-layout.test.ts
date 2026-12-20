import { describe, expect, it } from "vitest";
import { layoutFor } from "./ui/fixed-toolbar-buttons";

const widths = {
	history: 76,
	insert: 160,
	marks: 170,
	lists: 140,
	link: 76,
	media: 108,
	indent: 76,
	more: 44,
	highlight: 44,
};
const total = Object.values(widths).reduce((a, b) => a + b, 0);

describe("the fixed toolbar's layout (P-93)", () => {
	it("shows everything when it fits, and when nothing can be measured", () => {
		expect(layoutFor(total, widths).hidden.size).toBe(0);
		expect(layoutFor(0, widths)).toMatchObject({ compact: false });
		expect(layoutFor(0, widths).hidden.size).toBe(0);
	});

	it("moves the last groups into the menu when the window is narrower than the toolbar", () => {
		// 1040 px of window is about 800 px of toolbar: Outdent and Indent, More and Highlight were off the edge
		const { compact, hidden } = layoutFor(800, widths);
		expect(compact).toBe(false);
		expect([...hidden]).toEqual(["indent", "more", "highlight"]);
	});

	it("keeps room for the menu button itself", () => {
		const { hidden } = layoutFor(total - 1, widths);
		expect([...hidden]).toContain("highlight");
		expect([...hidden]).not.toContain("history");
	});

	it("is the compact set on a phone", () => {
		expect(layoutFor(390, widths)).toMatchObject({ compact: true });
		expect(layoutFor(519, widths).compact).toBe(true);
		expect(layoutFor(520, widths).compact).toBe(false);
	});
});
