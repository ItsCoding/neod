import { describe, expect, test } from "vitest";
import {
	approach,
	around,
	frameOf,
	MAX_K,
	toScreen,
	towards,
	zoomAt,
} from "./camera";

const size = { w: 800, h: 600 };
const inside = ([x, y]: readonly [number, number]) =>
	x >= 0 && x <= size.w && y >= 0 && y <= size.h;

describe("the camera", () => {
	const points = [
		{ x: -900, y: -40, r: 12 },
		{ x: 1200, y: 700, r: 12 },
		{ x: 0, y: 0, r: 80 },
	];

	test("fitting shows every dot", () => {
		const cam = frameOf(points, size, { min: 120, maxK: 2 });
		for (const p of points)
			expect(inside(toScreen(cam as never, size, p.x, p.y))).toBe(true);
		expect(frameOf([], size, { min: 120, maxK: 2 })).toBeNull();
	});

	test("one dot alone is not blown up", () => {
		const cam = frameOf([{ x: 5, y: 5, r: 12 }], size, { min: 120, maxK: 2 });
		expect(cam?.k).toBe(2);
	});

	test("a chosen dot goes to the middle, and near neighbours set the zoom", () => {
		const centre = { x: 100, y: 50 };
		const close = [
			{ x: 140, y: 50 },
			{ x: 100, y: 90 },
			{ x: 60, y: 20 },
		];
		const cam = around(centre, close, size, { project: false, low: 0 });
		expect(toScreen(cam, size, 100, 50)).toEqual([400, 300]);
		expect(cam.k).toBeGreaterThanOrEqual(1.35);
		// a far one may lie outside: its line leads there
		const far = around(centre, [...close, { x: 4000, y: 50 }], size, {
			project: false,
			low: 0,
		});
		expect(far.k).toBe(cam.k);
	});

	test("room for the card at the bottom lifts the dot", () => {
		const cam = around({ x: 0, y: 0 }, [], size, { project: false, low: 150 });
		expect(toScreen(cam, size, 0, 0)[1]).toBeCloseTo(225);
	});

	test("zooming keeps the point under the pointer", () => {
		const cam = { x: 10, y: 20, k: 1 };
		const next = zoomAt(cam, 2, 600, 100, size);
		expect(next.k).toBe(2);
		// the world point that was at 600/100 is still there
		expect(toScreen(next, size, 210, -180)).toEqual([600, 100]);
		expect(zoomAt(cam, 1000, 0, 0, size).k).toBe(MAX_K);
	});

	test("it glides to its place, or jumps where motion is reduced", () => {
		const from = { x: 0, y: 0, k: 1 };
		const to = { x: 100, y: -100, k: 2 };
		expect(approach(from, to, 0.016, true)).toEqual({
			cam: to,
			moving: false,
		});
		let state = approach(from, to, 0.016, false);
		expect(state.moving).toBe(true);
		expect(state.cam.x).toBeGreaterThan(0);
		expect(state.cam.x).toBeLessThan(100);
		for (let i = 0; i < 200 && state.moving; i++)
			state = approach(state.cam, to, 0.016, false);
		expect(state).toEqual({ cam: to, moving: false });
	});

	test("an arrow goes to the dot that lies that way", () => {
		const from = { x: 0, y: 0 };
		const dots = [
			{ id: "right", x: 50, y: 5 },
			{ id: "far-right", x: 400, y: 0 },
			{ id: "up", x: 3, y: -40 },
			{ id: "left", x: -30, y: 0 },
		];
		expect(towards(from, [1, 0], dots)).toBe("right");
		expect(towards(from, [-1, 0], dots)).toBe("left");
		expect(towards(from, [0, -1], dots)).toBe("up");
		expect(towards(from, [0, 1], [dots[3] as (typeof dots)[0]])).toBeNull();
	});
});
