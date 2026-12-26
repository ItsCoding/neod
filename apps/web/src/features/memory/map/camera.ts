// The view of the map: a centre in the map's own units and a zoom. Pure.

export interface Camera {
	x: number;
	y: number;
	k: number;
}
export interface Size {
	w: number;
	h: number;
}
export interface Point {
	x: number;
	y: number;
}

export const MIN_K = 0.02;
export const MAX_K = 5;
export const clamp = (v: number, lo: number, hi: number) =>
	Math.max(lo, Math.min(hi, v));

export const toScreen = (
	cam: Camera,
	size: Size,
	x: number,
	y: number,
): [number, number] => [
	(x - cam.x) * cam.k + size.w / 2,
	(y - cam.y) * cam.k + size.h / 2,
];

/** The view that shows all of these; null for none. `top` and `bottom` are kept free for what lies over the drawing. */
export function frameOf(
	points: readonly (Point & { r: number })[],
	size: Size,
	{
		min,
		maxK,
		top = 36,
		bottom = 34,
	}: { min: number; maxK: number; top?: number; bottom?: number },
): Camera | null {
	if (points.length === 0) return null;
	let x0 = Number.POSITIVE_INFINITY;
	let x1 = Number.NEGATIVE_INFINITY;
	let y0 = Number.POSITIVE_INFINITY;
	let y1 = Number.NEGATIVE_INFINITY;
	for (const p of points) {
		x0 = Math.min(x0, p.x - p.r);
		x1 = Math.max(x1, p.x + p.r);
		y0 = Math.min(y0, p.y - p.r);
		y1 = Math.max(y1, p.y + p.r);
	}
	const pad = size.w < 500 ? 36 : 60;
	const k = clamp(
		Math.min(
			(size.w - pad) / Math.max(min, x1 - x0),
			(size.h - pad - top - bottom) / Math.max(min, y1 - y0),
		),
		MIN_K,
		maxK,
	);
	return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 + (bottom - top) / 2 / k, k };
}

/**
 * The chosen dot in the middle, zoomed by its near neighbours only: far ones may lie outside, their lines lead there.
 * `low` is the height the card of a phone covers at the bottom.
 */
export function around(
	centre: Point,
	others: readonly Point[],
	size: Size,
	{ project, low }: { project: boolean; low: number },
): Camera {
	const offsets = others
		.map((p) => [Math.abs(p.x - centre.x), Math.abs(p.y - centre.y)] as const)
		.sort((a, b) => Math.hypot(...a) - Math.hypot(...b));
	let halfX = 60;
	let halfY = 60;
	for (const [i, [dx, dy]] of offsets.entries())
		if (project || i < 3 || Math.hypot(dx, dy) < 150) {
			halfX = Math.max(halfX, dx);
			halfY = Math.max(halfY, dy);
		}
	const fitK = Math.min(
		(size.w / 2 - 40) / halfX,
		((size.h - low) / 2 - 56) / halfY,
	);
	const [lo, hi] = project ? [0.5, 2] : size.w < 500 ? [1.2, 1.8] : [1.35, 2.2];
	const k = clamp(fitK, lo, hi);
	return { x: centre.x, y: centre.y + low / 2 / k, k };
}

/** Zoom by a factor; the point of the map under (px, py) stays there. */
export function zoomAt(
	cam: Camera,
	factor: number,
	px: number,
	py: number,
	size: Size,
): Camera {
	const k = clamp(cam.k * factor, MIN_K, MAX_K);
	return {
		x: cam.x + (px - size.w / 2) * (1 / cam.k - 1 / k),
		y: cam.y + (py - size.h / 2) * (1 / cam.k - 1 / k),
		k,
	};
}

/** One step of the way to the target; `instant` where motion is reduced. */
export function approach(
	cam: Camera,
	target: Camera,
	dt: number,
	instant: boolean,
): { cam: Camera; moving: boolean } {
	const dk = Math.log(target.k / cam.k);
	const there =
		Math.abs(target.x - cam.x) * cam.k <= 0.4 &&
		Math.abs(target.y - cam.y) * cam.k <= 0.4 &&
		Math.abs(dk) <= 0.002;
	if (instant || there) return { cam: target, moving: false };
	const e = 1 - Math.exp(-dt * 8);
	return {
		cam: {
			x: cam.x + (target.x - cam.x) * e,
			y: cam.y + (target.y - cam.y) * e,
			k: cam.k * Math.exp(dk * e),
		},
		moving: true,
	};
}

/** The dot that lies in a direction from here: near, and close to the straight line. */
export function towards(
	from: Point,
	[dx, dy]: readonly [number, number],
	dots: readonly (Point & { id: string })[],
): string | null {
	let best: string | null = null;
	let score = Number.POSITIVE_INFINITY;
	for (const dot of dots) {
		const vx = dot.x - from.x;
		const vy = dot.y - from.y;
		if (vx * dx + vy * dy <= 0) continue;
		const s = Math.hypot(vx, vy) + Math.abs(vx * dy - vy * dx) * 1.5;
		if (s < score) {
			score = s;
			best = dot.id;
		}
	}
	return best;
}
