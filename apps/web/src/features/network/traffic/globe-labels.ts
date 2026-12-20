// Labels on the globe must not sit on top of each other. A label is a box {x (left), y (vertical centre), w}; its height is fixed.
// The Home label is reserved first, so it always wins; then the labels that must show (the hovered or highlighted marker), then the
// heaviest destinations. A label tries four spots around its dot and gives up when none is free.

export type Box = { x: number; y: number; w: number };

export const LABEL_H = 13;
const GAP = 4;

/** Whether two labels touch: they overlap in x (with a gap) and are less than a line apart in y. */
export function overlaps(a: Box, b: Box): boolean {
	return (
		a.x < b.x + b.w + GAP &&
		a.x + a.w + GAP > b.x &&
		Math.abs(a.y - b.y) < LABEL_H
	);
}

export type LabelRequest = {
	id: string;
	/** The dot the label belongs to. */
	x: number;
	y: number;
	/** The text width in pixels. */
	w: number;
	/** Shown whatever the limit (hovered, pinned or highlighted). */
	forced?: boolean;
};

/**
 * Picks a spot for each label. `requests` are in priority order; `reserved` boxes (the Home label) are taken first; `max` limits the
 * labels that are not forced; `width` bounds the spots. Returns the spot of each label that got one.
 */
export function placeLabels(
	requests: readonly LabelRequest[],
	reserved: readonly Box[],
	width: number,
	max: number,
): Map<string, Box> {
	const boxes: Box[] = [...reserved];
	const placed = new Map<string, Box>();
	let count = 0;
	// forced labels come first whatever the order they were given in
	const ordered = [
		...requests.filter((r) => r.forced),
		...requests.filter((r) => !r.forced),
	];
	for (const r of ordered) {
		if (placed.has(r.id)) continue;
		if (!r.forced && count >= max) continue;
		const spots: [number, number][] = [
			[r.x + 9, r.y - 10],
			[r.x + 9, r.y + 11],
			[r.x - 9 - r.w, r.y - 10],
			[r.x - 9 - r.w, r.y + 11],
		];
		const at = spots.find(
			([x, y]) =>
				x > 6 &&
				x + r.w < width - 6 &&
				!boxes.some((b) => overlaps({ x, y, w: r.w }, b)),
		);
		if (!at) continue;
		if (!r.forced) count++;
		const box = { x: at[0], y: at[1], w: r.w };
		boxes.push(box);
		placed.set(r.id, box);
	}
	return placed;
}

/** The boxes the Home label takes: the word under the marker, and the marker itself. */
export function homeBoxes(hx: number, hy: number): Box[] {
	return [
		{ x: hx - 18, y: hy + 21, w: 36 },
		{ x: hx - 12, y: hy, w: 24 },
	];
}

/** A label's text, cut to 24 characters. */
export function labelText(text: string): string {
	return text.length > 24 ? `${text.slice(0, 23)}…` : text;
}
