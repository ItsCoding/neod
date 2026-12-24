import { describe, expect, it } from "vitest";
import { bordersOf, moveBorder, type Snapped } from "./borders";
import {
	LAYOUTS,
	offeredLayouts,
	placeOf,
	placeRect,
	samePlace,
	ZONES,
} from "./layouts";
import type { Rect } from "./types";

const ids = (width: number) => offeredLayouts(width).map((layout) => layout.id);

describe("offeredLayouts", () => {
	it("offers 5 layouts at 1280 px, 8 at 1720 and 9 at 2560", () => {
		expect(ids(1280)).toEqual([
			"halves",
			"half-two",
			"quarters",
			"rows",
			"centre",
		]);
		expect(ids(1720)).toHaveLength(8);
		expect(ids(1720)).toContain("thirds");
		expect(ids(1720)).not.toContain("wide-mid");
		expect(ids(2560)).toHaveLength(LAYOUTS.length);
	});

	it("offers a third only where it is at least 480 px wide", () => {
		expect(ids(1440)).toContain("thirds");
		expect(ids(1400)).not.toContain("thirds");
		expect(ids(1400)).not.toContain("big-left");
	});
});

describe("placeRect", () => {
	it("lets neighbours meet without a gap at any width", () => {
		for (const w of [1000, 1001, 1280, 1440, 1721, 2559]) {
			const area: Rect = { x: 80, y: 0, w, h: 777 };
			for (const layout of LAYOUTS) {
				const rects = layout.places.map((place) => placeRect(place, area));
				for (const rect of rects) {
					// Each right edge is another place's left edge or the end of the desktop (or of a centred window).
					const end = rect.x + rect.w;
					if (layout.id !== "centre")
						expect(
							end === area.x + w || rects.some((other) => other.x === end),
						).toBe(true);
				}
			}
		}
	});

	it("is the same place for a named half and the layout's half", () => {
		expect(samePlace(placeOf("halves", 0), ZONES.left)).toBe(true);
		expect(samePlace(placeOf("quarters", 3), ZONES.br)).toBe(true);
		expect(samePlace(placeOf("halves", 0), ZONES.right)).toBe(false);
		expect(placeOf("halves", 7)).toBeNull();
	});
});

const win = (id: string, x: number, y: number, w: number, h: number) =>
	({ id, place: { x, y, w, h }, min: { w: 300, h: 200 } }) as Snapped;

describe("shared borders", () => {
	it("finds the line between two halves and none without a neighbour", () => {
		expect(
			bordersOf([win("a", 0, 0, 0.5, 1), win("b", 0.5, 0, 0.5, 1)]),
		).toEqual([
			{ axis: "v", at: 0.5, before: ["a"], after: ["b"], from: 0, to: 1 },
		]);
		expect(bordersOf([win("a", 0, 0, 0.5, 1)])).toEqual([]);
		// Two windows that do not face each other share no line.
		expect(
			bordersOf([win("a", 0, 0, 0.5, 0.5), win("b", 0.5, 0.5, 0.5, 0.5)]),
		).toEqual([]);
	});

	it("moves every window on the line: in a 2 × 2 both rows", () => {
		const four = [
			win("a", 0, 0, 0.5, 0.5),
			win("b", 0.5, 0, 0.5, 0.5),
			win("c", 0, 0.5, 0.5, 0.5),
			win("d", 0.5, 0.5, 0.5, 0.5),
		];
		const [vertical] = bordersOf(four);
		if (!vertical) throw new Error("no border");
		const moved = moveBorder(vertical, four, 700, 1000);
		expect(moved?.at).toBe(0.7);
		expect(moved?.places.a?.w).toBe(0.7);
		expect(moved?.places.c?.w).toBe(0.7);
		expect(moved?.places.b?.x).toBe(0.7);
		expect(moved?.places.d?.w).toBeCloseTo(0.3);
	});

	it("stops where a window would go below its smallest size", () => {
		const two = [win("a", 0, 0, 0.5, 1), win("b", 0.5, 0, 0.5, 1)];
		const [line] = bordersOf(two);
		if (!line) throw new Error("no border");
		expect(moveBorder(line, two, 10, 1000)?.at).toBe(0.3);
		expect(moveBorder(line, two, 990, 1000)?.at).toBe(0.7);
		// No room at all: the desktop is narrower than both windows.
		expect(moveBorder(line, two, 200, 400)).toBeNull();
	});
});
