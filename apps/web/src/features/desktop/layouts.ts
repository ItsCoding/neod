import type { Place, Rect, TileZone } from "./types";

/**
 * The places a window can be snapped to, as data: a place is a part of the free desktop (0 to 1), so a snapped window
 * stays snapped when the browser is resized and a moved border keeps both neighbours. The picker on the green button, the
 * bar while dragging, the edges and the offer of other windows all read this list.
 */

export type LayoutId =
	| "halves"
	| "big-left"
	| "big-right"
	| "thirds"
	| "half-two"
	| "quarters"
	| "rows"
	| "wide-mid"
	| "centre";

export type LayoutPlace = Place & { name: string };

export type Layout = {
	id: LayoutId;
	/** Has a third or a quarter column: offered only where that is wide enough. */
	narrowColumns?: boolean;
	places: readonly LayoutPlace[];
};

/** The narrowest third or quarter column that is still offered (px). */
export const MIN_PLACE = 480;

const T = 1 / 3;
const at = (
	x: number,
	y: number,
	w: number,
	h: number,
	name: string,
): LayoutPlace => ({ x, y, w, h, name });

export const LAYOUTS: readonly Layout[] = [
	{
		id: "halves",
		places: [at(0, 0, 0.5, 1, "Left half"), at(0.5, 0, 0.5, 1, "Right half")],
	},
	{
		id: "big-left",
		narrowColumns: true,
		places: [
			at(0, 0, 2 * T, 1, "Left two thirds"),
			at(2 * T, 0, T, 1, "Right third"),
		],
	},
	{
		id: "big-right",
		narrowColumns: true,
		places: [
			at(0, 0, T, 1, "Left third"),
			at(T, 0, 2 * T, 1, "Right two thirds"),
		],
	},
	{
		id: "thirds",
		narrowColumns: true,
		places: [
			at(0, 0, T, 1, "Left third"),
			at(T, 0, T, 1, "Middle third"),
			at(2 * T, 0, T, 1, "Right third"),
		],
	},
	{
		id: "half-two",
		places: [
			at(0, 0, 0.5, 1, "Left half"),
			at(0.5, 0, 0.5, 0.5, "Top right quarter"),
			at(0.5, 0.5, 0.5, 0.5, "Bottom right quarter"),
		],
	},
	{
		id: "quarters",
		places: [
			at(0, 0, 0.5, 0.5, "Top left quarter"),
			at(0.5, 0, 0.5, 0.5, "Top right quarter"),
			at(0, 0.5, 0.5, 0.5, "Bottom left quarter"),
			at(0.5, 0.5, 0.5, 0.5, "Bottom right quarter"),
		],
	},
	{
		id: "rows",
		places: [at(0, 0, 1, 0.5, "Top half"), at(0, 0.5, 1, 0.5, "Bottom half")],
	},
	{
		id: "wide-mid",
		narrowColumns: true,
		places: [
			at(0, 0, 0.25, 1, "Left column"),
			at(0.25, 0, 0.5, 1, "Middle half"),
			at(0.75, 0, 0.25, 1, "Right column"),
		],
	},
	{ id: "centre", places: [at(1 / 6, 0, 2 * T, 1, "Centred")] },
];

export const layoutOf = (id: LayoutId): Layout =>
	LAYOUTS.find((layout) => layout.id === id) as Layout;

/** The layouts a desktop `width` px wide offers: halves and quarters always, thirds only where they are wide enough. */
export function offeredLayouts(width: number): Layout[] {
	return LAYOUTS.filter(
		(layout) =>
			!layout.narrowColumns ||
			// One px of slack: a third of 1440 px is 479.99999 as a number.
			Math.min(...layout.places.map((place) => place.w)) * width >=
				MIN_PLACE - 1,
	);
}

/** The place of a layout without its name (what a window stores). */
export function placeOf(layout: LayoutId, index: number): Place | null {
	const found = layoutOf(layout)?.places[index];
	return found ? { x: found.x, y: found.y, w: found.w, h: found.h } : null;
}

/** The halves and quarters the keys, the menus and the screen edges name. */
export const ZONES: Readonly<Record<TileZone, Place>> = {
	left: { x: 0, y: 0, w: 0.5, h: 1 },
	right: { x: 0.5, y: 0, w: 0.5, h: 1 },
	tl: { x: 0, y: 0, w: 0.5, h: 0.5 },
	tr: { x: 0.5, y: 0, w: 0.5, h: 0.5 },
	bl: { x: 0, y: 0.5, w: 0.5, h: 0.5 },
	br: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
};

const NEAR = 0.002;
const near = (a: number, b: number) => Math.abs(a - b) < NEAR;

export const samePlace = (a: Place | null, b: Place | null) =>
	a === b ||
	(a !== null &&
		b !== null &&
		near(a.x, b.x) &&
		near(a.y, b.y) &&
		near(a.w, b.w) &&
		near(a.h, b.h));

/** How much of `of` the place `by` covers (0 to 1). */
export function coverage(of: Place, by: Place): number {
	const w = Math.max(
		0,
		Math.min(of.x + of.w, by.x + by.w) - Math.max(of.x, by.x),
	);
	const h = Math.max(
		0,
		Math.min(of.y + of.h, by.y + by.h) - Math.max(of.y, by.y),
	);
	return (w * h) / (of.w * of.h);
}

/**
 * The pixels of a place in `area`. Both edges are cut from the fraction, so two places that share an edge meet without a
 * gap or an overlap.
 */
export function placeRect(place: Place, area: Rect): Rect {
	const edge = (fraction: number, size: number) =>
		Math.floor(fraction * size + 1e-6);
	const x = edge(place.x, area.w);
	const y = edge(place.y, area.h);
	return {
		x: area.x + x,
		y: area.y + y,
		w: edge(place.x + place.w, area.w) - x,
		h: edge(place.y + place.h, area.h) - y,
	};
}
