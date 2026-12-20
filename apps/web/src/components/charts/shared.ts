import {
	type KeyboardEvent,
	type PointerEvent,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

export type Point = [number, number];

/** Interactive chart boxes are focusable groups so keyboard users can step through points. */
export const chartBoxProps = (label: string) => ({
	role: "group",
	tabIndex: 0,
	"aria-label": label,
});

export const clamp = (v: number, lo: number, hi: number) =>
	Math.min(hi, Math.max(lo, v));

/** Measured pixel width of the chart box (charts draw at real size so text stays crisp). */
export function useWidth<T extends HTMLElement>(fallback = 320) {
	const ref = useRef<T>(null);
	const [width, setWidth] = useState(fallback);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const read = () => {
			const w = Math.round(el.clientWidth);
			if (w >= 20) setWidth(w);
		};
		read();
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(read);
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	return [ref, width] as const;
}

/** Catmull-Rom style smooth path through points, as in the click dummy. */
export function smooth(pts: Point[]) {
	const f = (n: number) => n.toFixed(1);
	// indices clamp to the ends, which duplicates the end points as in the click dummy
	const at = (i: number) => pts[clamp(i, 0, pts.length - 1)] as Point;
	let d = `M${f(at(0)[0])},${f(at(0)[1])}`;
	for (let i = 0; i < pts.length - 1; i++) {
		const p0 = at(i - 1);
		const p1 = at(i);
		const p2 = at(i + 1);
		const p3 = at(i + 2);
		d += `C${f(p1[0] + (p2[0] - p0[0]) / 6)},${f(p1[1] + (p2[1] - p0[1]) / 6)} ${f(p2[0] - (p3[0] - p1[0]) / 6)},${f(p2[1] - (p3[1] - p1[1]) / 6)} ${f(p2[0])},${f(p2[1])}`;
	}
	return d;
}

/**
 * Hover and keyboard selection of one of `count` points. Returns props for the chart box:
 * pointer move picks the nearest slot, arrow keys / Home / End step, Escape clears.
 */
export function useActiveIndex(
	count: number,
	slotAt: (x: number, box: DOMRect) => number,
	initial: () => number,
) {
	const [active, setActive] = useState<number | null>(null);
	const pick = (e: PointerEvent<HTMLElement>) =>
		setActive(
			clamp(
				slotAt(e.clientX, e.currentTarget.getBoundingClientRect()),
				0,
				count - 1,
			),
		);
	const props = {
		onPointerMove: pick,
		onPointerDown: pick,
		onPointerLeave: () => setActive(null),
		onPointerCancel: () => setActive(null),
		onFocus: () => setActive((a) => a ?? initial()),
		onBlur: () => setActive(null),
		onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
			const at = active ?? initial();
			const next =
				e.key === "ArrowLeft"
					? at - 1
					: e.key === "ArrowRight"
						? at + 1
						: e.key === "Home"
							? 0
							: e.key === "End"
								? count - 1
								: null;
			if (e.key === "Escape") setActive(null);
			if (next === null) return;
			e.preventDefault();
			setActive(clamp(next, 0, count - 1));
		},
	};
	return [active, props] as const;
}

/** Positions a tooltip over `px`, kept inside the box. */
export function placeTip(
	tip: HTMLElement | null,
	px: number,
	boxWidth: number,
) {
	if (!tip) return;
	tip.style.left = `${Math.max(2, Math.min(boxWidth - tip.offsetWidth - 2, px - tip.offsetWidth / 2))}px`;
}
