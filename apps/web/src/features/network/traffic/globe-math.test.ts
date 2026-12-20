import { describe, expect, it } from "vitest";
import {
	arcPoints,
	arcWidth,
	facesViewer,
	fromVec,
	hitTest,
	isVisible,
	orbitPosition,
	placeCard,
	pointAt,
	project,
	rotation,
	toVec,
	viewOf,
	wrapLon,
} from "./globe-math";

const near = (a: number, b: number, d = 1e-9) =>
	expect(Math.abs(a - b)).toBeLessThan(d);

describe("projection", () => {
	it("puts the point the view is centred on in the middle, facing the viewer", () => {
		const r = rotation(10, 40);
		const p = project(r, toVec(40, 10));
		near(p[0], 0);
		near(p[1], 0);
		near(p[2], 1);
	});

	it("puts north above the centre and east to the right", () => {
		const r = rotation(0, 0);
		const north = project(r, toVec(60, 0));
		expect(north[1]).toBeGreaterThan(0.8);
		near(north[0], 0);
		const east = project(r, toVec(0, 45));
		expect(east[0]).toBeGreaterThan(0.7);
		near(east[1], 0);
	});

	it("keeps every point inside the unit disc, and the far side has negative depth", () => {
		const r = rotation(0, 0);
		for (let lat = -90; lat <= 90; lat += 15) {
			for (let lon = -180; lon <= 180; lon += 20) {
				const p = project(r, toVec(lat, lon));
				expect(Math.hypot(p[0], p[1])).toBeLessThanOrEqual(1 + 1e-9);
			}
		}
		const back = project(r, toVec(0, 180));
		expect(back[2]).toBeLessThan(0);
	});

	it("culls the back face: a point behind the globe is not drawn, one on the near side is", () => {
		const r = rotation(0, 0);
		expect(facesViewer(project(r, toVec(0, 90)), 0.02)).toBe(false); // on the rim
		expect(facesViewer(project(r, toVec(0, 20)))).toBe(true);
		expect(facesViewer(project(r, toVec(0, 170)))).toBe(false);
		// a lifted arc point behind the globe is still seen when it rises beyond the rim
		expect(isVisible(project(r, toVec(0, 170)))).toBe(false);
		const lifted = project(r, [
			toVec(0, 100)[0] * 1.3,
			toVec(0, 100)[1] * 1.3,
			toVec(0, 100)[2] * 1.3,
		]);
		expect(isVisible(lifted)).toBe(true);
	});
});

describe("vectors", () => {
	it("round-trips latitude and longitude", () => {
		const v = fromVec(toVec(49.2, 10.4));
		near(v.lat, 49.2, 1e-9);
		near(v.lon, 10.4, 1e-9);
	});

	it("aims at a place but keeps the latitude away from the poles", () => {
		expect(viewOf(toVec(85, 20)).lat).toBe(60);
		expect(viewOf(toVec(-85, 20)).lat).toBe(-60);
		near(viewOf(toVec(30, 20)).lon, 20, 1e-9);
	});

	it("wraps longitudes", () => {
		expect(wrapLon(190)).toBe(-170);
		expect(wrapLon(-190)).toBe(170);
		expect(wrapLon(10)).toBe(10);
	});
});

describe("great-circle arcs", () => {
	const a = toVec(49.2, 10.4);
	const b = toVec(37.8, -122.4);

	it("starts and ends on the sphere at the two places", () => {
		const pts = arcPoints(a, b, 56, 0.2);
		expect(pts).toHaveLength(56);
		const first = pts[0] as readonly number[];
		const last = pts.at(-1) as readonly number[];
		for (let i = 0; i < 3; i++) {
			near(first[i] as number, a[i] as number, 1e-9);
			near(last[i] as number, b[i] as number, 1e-9);
		}
	});

	it("rises in the middle by the lift and never dips below the sphere", () => {
		const pts = arcPoints(a, b, 57, 0.25);
		const radius = (p: readonly number[]) =>
			Math.hypot(p[0] ?? 0, p[1] ?? 0, p[2] ?? 0);
		near(radius(pts[28] as readonly number[]), 1.25, 1e-6);
		for (const p of pts) expect(radius(p)).toBeGreaterThanOrEqual(1 - 1e-9);
	});

	it("stays on the great circle: the middle point lies in the plane of the two ends", () => {
		const pts = arcPoints(a, b, 57, 0);
		const m = pts[28] as readonly number[];
		// triple product of a, b and the middle is zero when the three are coplanar with the centre
		const cross = [
			a[1] * b[2] - a[2] * b[1],
			a[2] * b[0] - a[0] * b[2],
			a[0] * b[1] - a[1] * b[0],
		];
		near(
			(cross[0] ?? 0) * (m[0] ?? 0) +
				(cross[1] ?? 0) * (m[1] ?? 0) +
				(cross[2] ?? 0) * (m[2] ?? 0),
			0,
			1e-9,
		);
	});
});

describe("widths", () => {
	it("grows with bytes, within bounds, and is fixed when bytes are off", () => {
		const w = [0, 1e3, 1e6, 1e9, 1e12].map((b) => arcWidth(b, false));
		for (let i = 1; i < w.length; i++)
			expect(w[i]).toBeGreaterThanOrEqual(w[i - 1] as number);
		expect(Math.min(...w)).toBeGreaterThanOrEqual(0.9);
		expect(Math.max(...w)).toBeLessThanOrEqual(4.2);
		expect(arcWidth(0, true)).toBe(arcWidth(1e12, true));
	});
});

describe("orbit and polylines", () => {
	it("spreads orbiting destinations over two rings around Home", () => {
		const home = { x: 100, y: 100 };
		const spots = [0, 1, 2, 3].map((i) => orbitPosition(i, 4, 0, home));
		const dist = spots.map((s) =>
			Math.hypot(s.x - home.x, (s.y - home.y) / 0.8),
		);
		near(dist[0] as number, 17, 1e-9);
		near(dist[1] as number, 26, 1e-9);
		expect(
			new Set(spots.map((s) => `${s.x.toFixed(2)},${s.y.toFixed(2)}`)).size,
		).toBe(4);
	});

	it("finds a point along a polyline and nothing where it is hidden", () => {
		const sp = [
			{ x: 0, y: 0, v: true },
			{ x: 10, y: 0, v: true },
			{ x: 20, y: 0, v: false },
		];
		expect(pointAt(sp, 0.25)).toEqual({ x: 5, y: 0 });
		expect(pointAt(sp, 0.75)).toBeNull();
		expect(pointAt([], 0.5)).toBeNull();
	});
});

describe("hit test", () => {
	const g = {
		cx: 200,
		cy: 200,
		R: 150,
		home: { x: 220, y: 190, v: true },
		markers: [
			{ id: "a", x: 100, y: 100, v: true },
			{ id: "b", x: 104, y: 104, v: true },
			{ id: "hidden", x: 300, y: 300, v: false },
		],
		arcs: [
			{
				markerId: "a",
				dir: "in" as const,
				lw: 2,
				sp: [
					{ x: 120, y: 250, v: true },
					{ x: 140, y: 250, v: true },
				],
			},
		],
	};

	it("hits Home before anything near it, then the nearest marker, then an arc", () => {
		expect(hitTest(221, 191, g)).toEqual({ kind: "home" });
		expect(hitTest(101, 101, g)).toEqual({ kind: "node", id: "a" });
		expect(hitTest(106, 106, g)).toEqual({ kind: "node", id: "b" });
		expect(hitTest(141, 252, g)).toEqual({ kind: "arc", id: "a", dir: "in" });
	});

	it("ignores hidden markers and anything far from the globe", () => {
		expect(hitTest(300, 300, g)).toBeNull();
		expect(hitTest(2000, 2000, g)).toBeNull();
		expect(hitTest(150, 150, g)).toBeNull();
	});
});

describe("card placement", () => {
	const box = { w: 800, h: 486 };

	it("goes beside the pointer, and moves to its left near the right edge", () => {
		expect(placeCard(100, 100, 356, 150, box)).toEqual({ left: 100, top: 100 });
		const near = placeCard(600, 100, 356, 150, box);
		expect(near.left + 356).toBeLessThan(600);
		expect(near.left).toBeGreaterThanOrEqual(8);
	});

	it("moves up near the bottom and never leaves the box", () => {
		const p = placeCard(100, 450, 356, 150, box);
		expect(p.top + 150).toBeLessThanOrEqual(486 - 8);
		expect(placeCard(5, 5, 900, 900, box).left).toBeGreaterThanOrEqual(8);
	});
});
