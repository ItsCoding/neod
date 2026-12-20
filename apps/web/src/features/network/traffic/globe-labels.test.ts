import { describe, expect, it } from "vitest";
import { homeBoxes, labelText, overlaps, placeLabels } from "./globe-labels";

describe("label collisions", () => {
	it("two labels overlap when they are close in both x and y, not when a line apart", () => {
		expect(overlaps({ x: 0, y: 0, w: 50 }, { x: 40, y: 5, w: 50 })).toBe(true);
		expect(overlaps({ x: 0, y: 0, w: 50 }, { x: 40, y: 14, w: 50 })).toBe(
			false,
		);
		expect(overlaps({ x: 0, y: 0, w: 50 }, { x: 60, y: 0, w: 50 })).toBe(false);
	});

	it("two dots at the same place get different spots; none sits on top of another", () => {
		const out = placeLabels(
			[
				{ id: "a", x: 300, y: 200, w: 80 },
				{ id: "b", x: 300, y: 200, w: 80 },
				{ id: "c", x: 300, y: 200, w: 80 },
			],
			[],
			800,
			7,
		);
		const boxes = [...out.values()];
		expect(boxes.length).toBeGreaterThanOrEqual(2);
		for (let i = 0; i < boxes.length; i++)
			for (let j = i + 1; j < boxes.length; j++)
				expect(overlaps(boxes[i] as never, boxes[j] as never)).toBe(false);
	});

	it("the Home label wins: a destination whose spots all hit it gets no label, others are kept", () => {
		const home = homeBoxes(400, 300);
		const out = placeLabels(
			[
				{ id: "near-home", x: 400, y: 300, w: 60 },
				{ id: "far", x: 150, y: 100, w: 60 },
			],
			home,
			800,
			7,
		);
		const near = out.get("near-home");
		if (near) for (const h of home) expect(overlaps(near, h)).toBe(false);
		expect(out.has("far")).toBe(true);
	});

	it("forced labels (the hovered dot) come first and ignore the limit", () => {
		const out = placeLabels(
			[
				{ id: "heavy1", x: 100, y: 100, w: 50 },
				{ id: "heavy2", x: 300, y: 100, w: 50 },
				{ id: "hovered", x: 500, y: 100, w: 50, forced: true },
			],
			[],
			800,
			1,
		);
		expect(out.has("hovered")).toBe(true);
		expect(out.has("heavy1")).toBe(true);
		expect(out.has("heavy2")).toBe(false);
	});

	it("keeps labels inside the globe's box", () => {
		const out = placeLabels(
			[{ id: "edge", x: 790, y: 100, w: 90 }],
			[],
			800,
			7,
		);
		const box = out.get("edge");
		expect(box).toBeTruthy();
		expect((box?.x ?? 0) + 90).toBeLessThan(794);
		expect(
			placeLabels([{ id: "cut", x: 5, y: 5, w: 900 }], [], 800, 7).size,
		).toBe(0);
	});

	it("cuts a long hostname", () => {
		expect(labelText("short.example")).toBe("short.example");
		expect(labelText("a-very-long-host-name.example.com")).toBe(
			"a-very-long-host-name.e…",
		);
	});
});
