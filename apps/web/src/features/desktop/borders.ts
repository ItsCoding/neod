import type { Place, Size, WinId } from "./types";

/**
 * The shared borders of snapped neighbours. A line moves every snapped window that touches it (in a 2 × 2, both rows).
 * Pure: places are parts of the desktop, so nothing here needs the DOM.
 */

export type Snapped = { id: WinId; place: Place; min: Size };

export type Border = {
	/** "v": a vertical line, moved left and right. */
	axis: "v" | "h";
	/** Where the line is, as a part of the desktop. */
	at: number;
	/** The windows left of (above) and right of (below) the line. */
	before: WinId[];
	after: WinId[];
	/** The stretch of the line, as parts of the other direction. */
	from: number;
	to: number;
};

const NEAR = 0.002;

const sides = (axis: "v" | "h", place: Place) =>
	axis === "v"
		? {
				start: place.x,
				size: place.w,
				across: place.y,
				acrossSize: place.h,
			}
		: {
				start: place.y,
				size: place.h,
				across: place.x,
				acrossSize: place.w,
			};

export function bordersOf(windows: readonly Snapped[]): Border[] {
	const out: Border[] = [];
	for (const axis of ["v", "h"] as const) {
		const seen: number[] = [];
		for (const win of windows) {
			const own = sides(axis, win.place);
			const at = own.start + own.size;
			// The far side of the desktop is no border.
			if (at > 1 - NEAR || seen.some((v) => Math.abs(v - at) < NEAR)) continue;
			seen.push(at);
			const before = windows.filter((w) => {
				const s = sides(axis, w.place);
				return Math.abs(s.start + s.size - at) < NEAR;
			});
			const after = windows.filter(
				(w) => Math.abs(sides(axis, w.place).start - at) < NEAR,
			);
			const touch = before.some((a) =>
				after.some((b) => {
					const p = sides(axis, a.place);
					const q = sides(axis, b.place);
					return (
						Math.min(p.across + p.acrossSize, q.across + q.acrossSize) -
							Math.max(p.across, q.across) >
						0.01
					);
				}),
			);
			if (!touch) continue;
			const all = [...before, ...after].map((w) => sides(axis, w.place));
			out.push({
				axis,
				at,
				before: before.map((w) => w.id),
				after: after.map((w) => w.id),
				from: Math.min(...all.map((s) => s.across)),
				to: Math.max(...all.map((s) => s.across + s.acrossSize)),
			});
		}
	}
	return out;
}

/**
 * The places after the line was moved to `px` (of `total` px in its direction): no window goes below its smallest size.
 * Null when there is no room to move it at all.
 */
export function moveBorder(
	border: Border,
	windows: readonly Snapped[],
	px: number,
	total: number,
): { at: number; places: Record<WinId, Place> } | null {
	const { axis } = border;
	const byId = new Map(windows.map((w) => [w.id, w]));
	const pick = (ids: readonly WinId[]) =>
		ids.flatMap((id) => {
			const win = byId.get(id);
			return win ? [win] : [];
		});
	const before = pick(border.before);
	const after = pick(border.after);
	const min = (w: Snapped) => (axis === "v" ? w.min.w : w.min.h);
	const lo = Math.max(
		...before.map((w) => sides(axis, w.place).start * total + min(w)),
	);
	const hi = Math.min(
		...after.map((w) => {
			const s = sides(axis, w.place);
			return (s.start + s.size) * total - min(w);
		}),
	);
	if (!(lo <= hi)) return null;
	const at = Math.min(Math.max(px, lo), hi) / total;
	const places: Record<WinId, Place> = {};
	for (const w of before) {
		const size = at - sides(axis, w.place).start;
		places[w.id] =
			axis === "v" ? { ...w.place, w: size } : { ...w.place, h: size };
	}
	for (const w of after) {
		const s = sides(axis, w.place);
		const size = s.start + s.size - at;
		places[w.id] =
			axis === "v"
				? { ...w.place, x: at, w: size }
				: { ...w.place, y: at, h: size };
	}
	return { at, places };
}
