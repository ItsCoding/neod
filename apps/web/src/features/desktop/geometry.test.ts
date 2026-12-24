import { describe, expect, it } from "vitest";
import {
	cascade,
	clampRect,
	pickUpRect,
	resizeRect,
	snapAt,
	zoneRect,
} from "./geometry";
import type { Rect } from "./types";

const area: Rect = { x: 0, y: 0, w: 1200, h: 700 };
const min = { w: 300, h: 200 };

describe("clampRect", () => {
	it("keeps a window that fits unchanged", () => {
		const rect = { x: 100, y: 50, w: 500, h: 300 };
		expect(clampRect(rect, area, min)).toEqual(rect);
	});

	it("keeps 48 px of the width reachable on both sides", () => {
		expect(clampRect({ x: -900, y: 10, w: 500, h: 300 }, area, min).x).toBe(
			-452,
		);
		expect(clampRect({ x: 5000, y: 10, w: 500, h: 300 }, area, min).x).toBe(
			1152,
		);
	});

	it("keeps the title bar inside vertically", () => {
		expect(clampRect({ x: 0, y: -80, w: 500, h: 300 }, area, min).y).toBe(0);
		expect(clampRect({ x: 0, y: 9000, w: 500, h: 300 }, area, min).y).toBe(
			700 - 38,
		);
	});

	it("enforces the minimum size and the area size", () => {
		const small = clampRect({ x: 0, y: 0, w: 10, h: 10 }, area, min);
		expect([small.w, small.h]).toEqual([300, 200]);
		const big = clampRect({ x: 0, y: 0, w: 4000, h: 4000 }, area, min);
		expect([big.w, big.h]).toEqual([1200, 700]);
	});

	it("shrinks below the minimum when the area itself is smaller", () => {
		const tiny: Rect = { x: 0, y: 0, w: 200, h: 150 };
		const rect = clampRect({ x: 0, y: 0, w: 500, h: 500 }, tiny, min);
		expect([rect.w, rect.h]).toEqual([200, 150]);
	});

	it("respects an area that does not start at the origin", () => {
		const offset: Rect = { x: 80, y: 0, w: 1000, h: 600 };
		expect(clampRect({ x: -900, y: 0, w: 400, h: 300 }, offset, min).x).toBe(
			-272,
		);
	});
});

describe("cascade", () => {
	it("offsets each new window down and right", () => {
		const a = cascade(0, { w: 600, h: 400 }, area, min);
		const b = cascade(1, { w: 600, h: 400 }, area, min);
		expect(b.x - a.x).toBe(28);
		expect(b.y - a.y).toBe(28);
	});

	it("starts over after eight windows", () => {
		expect(cascade(8, { w: 600, h: 400 }, area, min)).toEqual(
			cascade(0, { w: 600, h: 400 }, area, min),
		);
	});

	it("fits a window larger than the area", () => {
		const rect = cascade(0, { w: 5000, h: 5000 }, area, min);
		expect(rect.w).toBeLessThanOrEqual(area.w);
		expect(rect.h).toBeLessThanOrEqual(area.h);
	});

	it("keeps every cascaded window wholly inside the area, below the menu bar and above the Dock (P-42)", () => {
		// The area is the layer minus the Dock: 1440x900 screen, 28 px menu bar, a 64 px Dock plus margins.
		const layer: Rect = { x: 0, y: 0, w: 1440, h: 900 - 28 - 100 };
		for (const size of [
			{ w: 980, h: 640 },
			{ w: 1180, h: 760 },
			{ w: 1060, h: 700 },
		]) {
			for (let index = 0; index < 20; index += 1) {
				const rect = cascade(index, size, layer, { w: 420, h: 320 });
				expect(rect.x).toBeGreaterThanOrEqual(layer.x);
				expect(rect.y).toBeGreaterThanOrEqual(layer.y);
				expect(rect.x + rect.w).toBeLessThanOrEqual(layer.x + layer.w);
				expect(rect.y + rect.h).toBeLessThanOrEqual(layer.y + layer.h);
			}
		}
	});

	it("starts the steps over when the next one would not fit", () => {
		const layer: Rect = { x: 0, y: 0, w: 1000, h: 500 };
		const size = { w: 900, h: 480 };
		const rects = Array.from({ length: 12 }, (_, i) =>
			cascade(i, size, layer, min),
		);
		for (const rect of rects) {
			expect(rect.y + rect.h).toBeLessThanOrEqual(500);
			expect(rect.x + rect.w).toBeLessThanOrEqual(1000);
		}
		expect(new Set(rects.map((rect) => rect.y)).size).toBeLessThan(12);
	});

	it("never goes above or left of an area that does not start at the origin", () => {
		const layer: Rect = { x: 80, y: 0, w: 1000, h: 600 };
		for (let index = 0; index < 10; index += 1) {
			const rect = cascade(index, { w: 700, h: 500 }, layer, min);
			expect(rect.x).toBeGreaterThanOrEqual(80);
			expect(rect.x + rect.w).toBeLessThanOrEqual(1080);
		}
	});
});

describe("zoneRect", () => {
	it("splits the area into halves and quarters that tile it exactly", () => {
		expect(zoneRect("left", area)).toEqual({ x: 0, y: 0, w: 600, h: 700 });
		expect(zoneRect("right", area)).toEqual({ x: 600, y: 0, w: 600, h: 700 });
		expect(zoneRect("tl", area)).toEqual({ x: 0, y: 0, w: 600, h: 350 });
		expect(zoneRect("br", area)).toEqual({ x: 600, y: 350, w: 600, h: 350 });
		expect(zoneRect("max", area)).toEqual(area);
	});

	it("gives the odd pixel to the right and bottom halves", () => {
		const odd: Rect = { x: 0, y: 0, w: 1001, h: 501 };
		expect(zoneRect("left", odd).w + zoneRect("right", odd).w).toBe(1001);
		expect(zoneRect("tl", odd).h + zoneRect("bl", odd).h).toBe(501);
	});
});

describe("snapAt", () => {
	const quarter = (index: number) => ({
		kind: "place",
		layout: "quarters",
		index,
	});
	const half = (index: number) => ({ kind: "place", layout: "halves", index });

	it("returns null away from the edges", () => {
		expect(snapAt({ x: 600, y: 300 }, area)).toBeNull();
		expect(snapAt({ x: 9, y: 300 }, area)).toBeNull();
	});

	it("maps the side edges to halves", () => {
		expect(snapAt({ x: 0, y: 300 }, area)).toEqual(half(0));
		expect(snapAt({ x: 1199, y: 300 }, area)).toEqual(half(1));
		expect(snapAt({ x: 8, y: 300 }, area)).toEqual(half(0));
	});

	it("maps the top edge to maximize", () => {
		expect(snapAt({ x: 600, y: 0 }, area)).toEqual({ kind: "max" });
		expect(snapAt({ x: 600, y: 8 }, area)).toEqual({ kind: "max" });
	});

	it("maps the corners to quarters", () => {
		expect(snapAt({ x: 0, y: 10 }, area)).toEqual(quarter(0));
		expect(snapAt({ x: 1199, y: 10 }, area)).toEqual(quarter(1));
		expect(snapAt({ x: 5, y: 699 }, area)).toEqual(quarter(2));
		expect(snapAt({ x: 1195, y: 699 }, area)).toEqual(quarter(3));
		expect(snapAt({ x: 20, y: 0 }, area)).toEqual(quarter(0));
	});

	it("ignores the bottom edge where a third would be too narrow", () => {
		expect(snapAt({ x: 600, y: 699 }, area)).toBeNull();
	});

	it("gives a third along the bottom of a wide desktop", () => {
		const wide: Rect = { x: 0, y: 0, w: 1800, h: 900 };
		for (const [x, index] of [
			[300, 0],
			[900, 1],
			[1500, 2],
		] as const)
			expect(snapAt({ x, y: 899 }, wide)).toEqual({
				kind: "place",
				layout: "thirds",
				index,
			});
	});

	it("counts the pointer outside the area as touching the edge", () => {
		expect(snapAt({ x: -30, y: 300 }, area)).toEqual(half(0));
	});
});

describe("resizeRect", () => {
	const start: Rect = { x: 200, y: 100, w: 500, h: 400 };

	it("grows from the south-east corner", () => {
		expect(resizeRect(start, "se", 50, 30, min, area)).toEqual({
			x: 200,
			y: 100,
			w: 550,
			h: 430,
		});
	});

	it("moves the origin when the west or north edge moves", () => {
		expect(resizeRect(start, "nw", -40, -20, min, area)).toEqual({
			x: 160,
			y: 80,
			w: 540,
			h: 420,
		});
	});

	it("never goes below the minimum and keeps the opposite edge", () => {
		const rect = resizeRect(start, "w", 900, 0, min, area);
		expect(rect.w).toBe(300);
		expect(rect.x + rect.w).toBe(700);
	});

	it("stops at the edges of the area", () => {
		expect(resizeRect(start, "e", 5000, 0, min, area).x).toBe(200);
		const east = resizeRect(start, "e", 5000, 0, min, area);
		expect(east.x + east.w).toBe(1200);
		expect(resizeRect(start, "n", 0, -5000, min, area).y).toBe(0);
	});

	it("does not jump when the window already sticks out", () => {
		const out: Rect = { x: 1000, y: 100, w: 500, h: 400 };
		expect(resizeRect(out, "e", 0, 0, min, area)).toEqual(out);
	});
});

describe("pickUpRect", () => {
	it("restores the saved size under the pointer, keeping the relative spot", () => {
		const current = zoneRect("max", area);
		const rect = pickUpRect(
			current,
			{ x: 100, y: 100, w: 400, h: 300 },
			{ x: 600, y: 10 },
			area,
			min,
		);
		expect(rect.w).toBe(400);
		// The pointer was in the middle of the maximized title bar, so it is in the middle of the restored one.
		expect(rect.x).toBe(400);
	});
});
