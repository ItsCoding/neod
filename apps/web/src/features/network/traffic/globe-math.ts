// The geometry of the globe: an orthographic projection of the unit sphere, great-circle arcs that lift off the surface, the
// orbit of the destinations that have no place, and the hit test. Pure functions, no canvas: `globe-engine.ts` draws with them.

export const D2R = Math.PI / 180;

/** A point on the unit sphere (x towards lon 0 on the equator, y towards lon 90, z the north pole). */
export type Vec3 = readonly [number, number, number];
/** Screen x and y in units of the globe's radius (y up) and the depth: positive faces the viewer. */
export type Projected = readonly [number, number, number];

/** Where the neo host sits. The server does not know where the host lives, so this is a fixed place in the middle of Europe. */
export const HOME = { lat: 49.2, lon: 10.4, name: "neod (host)" } as const;

/** The view the globe opens on, and where Home returns to. */
export const HOME_VIEW = { lon: HOME.lon, lat: 28 } as const;
export const INITIAL_VIEW = { lon: HOME.lon - 24, lat: 40 } as const;

export function toVec(lat: number, lon: number): Vec3 {
	const p = lat * D2R;
	const l = lon * D2R;
	return [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)];
}

/** The longitude and latitude (degrees) of a vector. */
export function fromVec(v: Vec3): { lat: number; lon: number } {
	return {
		lon: Math.atan2(v[1], v[0]) / D2R,
		lat: Math.asin(Math.max(-1, Math.min(1, v[2]))) / D2R,
	};
}

/** The view that centres a vector: its longitude, and its latitude held to +-60 degrees so the poles stay readable. */
export function viewOf(v: Vec3): { lon: number; lat: number } {
	const { lat, lon } = fromVec(v);
	return { lon, lat: Math.max(-60, Math.min(60, lat)) };
}

export type Rotation = { cl: number; sl: number; cp: number; sp: number };

/** The rotation that brings (lon0, lat0) to the middle of the view. */
export function rotation(lon0: number, lat0: number): Rotation {
	return {
		cl: Math.cos(lon0 * D2R),
		sl: Math.sin(lon0 * D2R),
		cp: Math.cos(lat0 * D2R),
		sp: Math.sin(lat0 * D2R),
	};
}

export function project(r: Rotation, v: Vec3): Projected {
	const x1 = v[0] * r.cl + v[1] * r.sl;
	const y1 = -v[0] * r.sl + v[1] * r.cl;
	return [y1, -x1 * r.sp + v[2] * r.cp, x1 * r.cp + v[2] * r.sp];
}

/** Whether a projected point can be seen: on the near side, or beyond the rim (an arc that lifts over the horizon). */
export function isVisible(p: Projected): boolean {
	return p[2] >= 0 || p[0] * p[0] + p[1] * p[1] >= 1;
}

/** Whether a point is on the near side (a marker or a land dot): a little margin keeps the ones on the rim off. */
export function facesViewer(p: Projected, margin = 0.02): boolean {
	return p[2] > margin;
}

export function angleBetween(a: Vec3, b: Vec3): number {
	const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
	return Math.acos(Math.max(-1, Math.min(1, dot)));
}

/**
 * The points of an arc from `a` to `b` along the great circle, lifted off the sphere by up to `lift` (1 + lift at the middle), so a
 * long arc rises higher than a short one. Every point is `steps` of the way; the ends are on the sphere.
 */
export function arcPoints(
	a: Vec3,
	b: Vec3,
	steps: number,
	lift: number,
): Vec3[] {
	const omega = angleBetween(a, b);
	const so = Math.sin(omega) || 1;
	const out: Vec3[] = [];
	for (let k = 0; k < steps; k++) {
		const u = k / (steps - 1);
		const s0 = Math.sin((1 - u) * omega) / so;
		const s1 = Math.sin(u * omega) / so;
		const up = 1 + lift * Math.sin(Math.PI * u);
		out.push([
			(a[0] * s0 + b[0] * s1) * up,
			(a[1] * s0 + b[1] * s1) * up,
			(a[2] * s0 + b[2] * s1) * up,
		]);
	}
	return out;
}

/** How high an arc between two places rises: more for a long one, less for an inbound one. */
export function arcLift(omega: number, inbound: boolean): number {
	return (0.06 + (0.26 * omega) / Math.PI) * (inbound ? 0.7 : 1);
}

/** The width of an arc in pixels: by bytes on a log scale, one fixed width when the kernel does not count bytes. */
export function arcWidth(weight: number, bytesOff: boolean): number {
	if (bytesOff) return 1.6;
	return Math.max(
		0.9,
		Math.min(4.2, 0.55 + 0.52 * Math.log10(1 + weight * 12)),
	);
}

/** The radius of a marker: by weight on a log scale. */
export function markerRadius(weight: number): number {
	return 2.6 + Math.min(3.2, Math.log10(1 + weight * 4) * 0.55);
}

/**
 * Where a destination without a place sits: on a small ring around Home (every other one on the second ring), turning slowly.
 * `index` and `count` spread them over the circle.
 */
export function orbitPosition(
	index: number,
	count: number,
	ts: number,
	home: { x: number; y: number },
): { x: number; y: number } {
	const angle = ts * 0.00025 + (index / Math.max(1, count)) * Math.PI * 2;
	const radius = 17 + (index % 2) * 9;
	return {
		x: home.x + Math.cos(angle) * radius,
		y: home.y + Math.sin(angle) * radius * 0.8,
	};
}

/** The point at fraction `t` (0 to 1) of an arc's screen polyline, or null where the arc is out of sight. */
export function pointAt(
	sp: readonly { x: number; y: number; v: boolean }[],
	t: number,
): { x: number; y: number } | null {
	if (sp.length < 2) return null;
	const f = t * (sp.length - 1);
	const i = Math.min(sp.length - 2, Math.floor(f));
	const a = sp[i];
	const b = sp[i + 1];
	if (!a || !b || !a.v || !b.v) return null;
	const u = f - i;
	return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
}

export type HitMarker = { id: string; x: number; y: number; v: boolean };
export type HitArc = {
	markerId: string;
	dir: "out" | "in";
	lw: number;
	sp: readonly { x: number; y: number; v: boolean }[];
};
export type Hit =
	| { kind: "home" }
	| { kind: "node"; id: string }
	| { kind: "arc"; id: string; dir: "out" | "in" };

/**
 * What is under (x, y): Home first, then the nearest marker within 9 px, then the nearest arc point within its width. The globe
 * is centred at (cx, cy) with radius R; nothing beyond 1.5 R is hit.
 */
export function hitTest(
	x: number,
	y: number,
	g: {
		cx: number;
		cy: number;
		R: number;
		home: { x: number; y: number; v: boolean };
		markers: readonly HitMarker[];
		arcs: readonly HitArc[];
	},
): Hit | null {
	if (Math.hypot(x - g.cx, y - g.cy) > g.R * 1.5) return null;
	if (g.home.v && Math.hypot(x - g.home.x, y - g.home.y) < 11)
		return { kind: "home" };
	let best: Hit | null = null;
	let bestD = 1e9;
	for (const m of g.markers) {
		if (!m.v) continue;
		const d = Math.hypot(x - m.x, y - m.y);
		if (d < 9 && d < bestD) {
			bestD = d;
			best = { kind: "node", id: m.id };
		}
	}
	if (best) return best;
	for (const a of g.arcs) {
		const limit = Math.max(6, a.lw + 3);
		for (const p of a.sp) {
			if (!p.v) continue;
			const d = Math.hypot(x - p.x, y - p.y);
			if (d < limit && d < bestD) {
				bestD = d;
				best = { kind: "arc", id: a.markerId, dir: a.dir };
			}
		}
	}
	return best;
}

/** Wraps a longitude into -180..180. */
export const wrapLon = (lon: number) =>
	((((lon + 540) % 360) + 360) % 360) - 180;

/**
 * Where the card goes: right and below the pointer, moved to the left of it when it would run out of the box on the right, and
 * up when it would run out at the bottom. `w` and `h` are the card's size, `box` the globe's.
 */
export function placeCard(
	x: number,
	y: number,
	w: number,
	h: number,
	box: { w: number; h: number },
): { left: number; top: number } {
	let left = x;
	let top = y;
	if (left + w > box.w - 8) left = Math.max(8, left - w - 28);
	if (top + h > box.h - 8) top = Math.max(8, box.h - h - 8);
	return { left, top };
}
