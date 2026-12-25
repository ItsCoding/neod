import { clamp, type Size } from "./camera";

// The names on the map. A name covers no other name, no bright dot and nothing that lies on the drawing: it is tried under,
// over, right and left of its dot, and left out until there is room (zoom in). Pure.

/** Left, top, right, bottom. */
export type Box = readonly [number, number, number, number];

export const overlaps = (a: Box, b: Box) =>
	a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];

export interface WantedLabel {
	id: string;
	/** Higher first. From 99 up the name is written even where there is no free place. */
	rank: number;
	text: string;
	/** The dot it names, on the screen. */
	x: number;
	y: number;
	r: number;
	/** More places to try, as the middle of the line: a project's name may stand over all of its dots. */
	also?: readonly (readonly [number, number])[];
}

export interface Label {
	id: string;
	text: string;
	x: number;
	y: number;
	box: Box;
	strong: boolean;
	/** It lies over something, so it gets a ground of its own. */
	plate: boolean;
}

const RTL =
	/^[^\p{L}]*[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}]/u;
/** The direction of the first letter. */
export const directionOf = (text: string): "ltr" | "rtl" =>
	RTL.test(text) ? "rtl" : "ltr";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** An emoji family has seven code points; a letter with hundreds of marks on it would be drawn over the whole map. */
const PARTS_MAX = 8;

/** The first `limit` characters as a person counts them. */
export function short(text: string, limit: number): string {
	const out: string[] = [];
	for (const { segment } of graphemes.segment(text)) {
		if (out.length === limit) {
			out.pop();
			return `${out.join("").trimEnd()}…`;
		}
		const parts = [...segment];
		out.push(
			parts.length > PARTS_MAX ? parts.slice(0, PARTS_MAX).join("") : segment,
		);
	}
	return out.join("");
}

/** No name is wider: emoji and wide scripts take more room a character. */
const WIDEST = 240;
/** The shorter forms of an important name that found no place, tried in turn. */
const SHORTER = [12, 6] as const;

const CELL = 64;

/** Boxes kept by where they are, so that a look for an overlap stays short with thousands of them. */
function boxes() {
	const cells = new Map<number, { id: string | null; box: Box }[]>();
	// boxes are on the screen or just beyond it, so a column never runs into the next
	const each = (box: Box, run: (key: number) => boolean) => {
		for (let x = Math.floor(box[0] / CELL); x <= Math.floor(box[2] / CELL); x++)
			for (
				let y = Math.floor(box[1] / CELL);
				y <= Math.floor(box[3] / CELL);
				y++
			)
				if (run(x * 65536 + y)) return true;
		return false;
	};
	return {
		add(box: Box, id: string | null = null) {
			each(box, (key) => {
				const have = cells.get(key);
				if (have) have.push({ id, box });
				else cells.set(key, [{ id, box }]);
				return false;
			});
		},
		hits: (box: Box, except?: string) =>
			each(box, (key) =>
				(cells.get(key) ?? []).some(
					(o) => (o.id === null || o.id !== except) && overlaps(box, o.box),
				),
			),
	};
}

export function placeLabels(
	wanted: readonly WantedLabel[],
	dots: readonly { id: string; box: Box }[],
	reserved: readonly Box[],
	size: Size,
	measure: (text: string, strong: boolean) => number,
	max: number,
): Label[] {
	const solid = boxes();
	for (const dot of dots) solid.add(dot.box, dot.id);
	/** Names and what lies on the drawing: what a plate keeps off too. */
	const texts = boxes();
	for (const box of reserved) texts.add(box);

	const placed: Label[] = [];
	const ordered = [...wanted].sort(
		(a, b) => b.rank - a.rank || a.id.localeCompare(b.id),
	);
	for (const { id, rank, text: whole, x, y, r, also = [] } of ordered) {
		if (placed.length >= max && rank < 99) break;
		if (x < 0 || x > size.w || y < 0 || y > size.h) continue;
		const strong = rank >= 80;
		/** The name cut to a width the map takes, with its places. */
		const tried = (name: string) => {
			let text = name;
			let w = measure(text, strong);
			for (let limit = [...graphemes.segment(name)].length; w > WIDEST; ) {
				limit = Math.floor(limit * 0.75);
				if (limit < 2) break;
				text = short(name, limit);
				w = measure(text, strong);
			}
			const inset = (v: number) => clamp(v, w / 2 + 4, size.w - w / 2 - 4);
			const spots = (
				[
					[inset(x), y + r + 12],
					[inset(x), y - r - 5],
					[x + r + 4 + w / 2, y + 4],
					[x - r - 4 - w / 2, y + 4],
					...also.map(([ax, ay]) => [inset(ax), ay] as const),
				] as const
			).map(([sx, sy]) => ({
				text,
				x: sx,
				y: sy,
				box: [sx - w / 2 - 3, sy - 11, sx + w / 2 + 3, sy + 4] as Box,
			}));
			return spots;
		};
		const within = (box: Box) =>
			box[0] >= 0 && box[2] <= size.w && box[1] >= 0 && box[3] <= size.h;
		const spots = tried(whole);
		const free = (some: typeof spots) =>
			some.find(
				(s) => within(s.box) && !texts.hits(s.box) && !solid.hits(s.box, id),
			);
		// a project's or a bubble's name is worth a shorter form before it is left out
		let found = free(spots);
		for (const limit of strong ? SHORTER : []) {
			if (found) break;
			found = free(tried(short(whole, limit)));
		}
		const spot =
			found ??
			(rank >= 99
				? (spots.find((s) => within(s.box) && !texts.hits(s.box)) ?? spots[0])
				: undefined);
		if (!spot) continue;
		texts.add(spot.box);
		placed.push({
			id,
			text: spot.text,
			x: spot.x,
			y: spot.y,
			box: spot.box,
			strong: strong || rank >= 99,
			plate: !found,
		});
	}
	return placed;
}
