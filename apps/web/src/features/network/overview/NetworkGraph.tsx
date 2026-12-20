import type { LanGraphPositions, LanTopology } from "@neo/shared";
import {
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { useResetLayout, useSetPosition } from "../queries";
import {
	type GraphNode,
	type GraphOrientation,
	layoutGraph,
	NODE_H,
	NODE_W,
} from "./graph-layout";
import { graphViewStore } from "./view-store";
import "./overview.css";

/** A container narrower than this lays the graph out top to bottom. */
export const NARROW_PX = 600;
const HEIGHT = 480;
const MIN_K = 0.25;
const FIT_MIN = 0.45;
/** A small network is magnified up to this much when it is fitted. */
const FIT_MAX = 1.4;
/** On a phone the width of the graph is fitted down to this much; a wider graph scrolls. */
const PHONE_FIT_MIN = 0.3;
const MAX_K = 3;
/** The pointer has to move this far (px) before a press on a node is a drag and not a click. */
const DRAG_SLOP = 4;

type Size = { w: number; h: number };
/** `k` px per unit of the drawing; (x, y) is the drawing point at the top left corner. */
type View = { x: number; y: number; k: number };

const clamp = (n: number, lo: number, hi: number) =>
	Math.min(hi, Math.max(lo, n));

/**
 * Wide layout: the whole graph in the view, centred, magnified up to `FIT_MAX` (a small network fills the canvas); never smaller
 * than `FIT_MIN`, then it starts at the top, around `focus.x` (the Internet node), and the rest is a pan away.
 * Narrow layout (a phone): the width of the graph fits the screen, the view is centred on the Router and the rest is a scroll away.
 */
function fit(
	layout: { width: number; height: number },
	size: Size,
	focus: { x: number; y: number },
	orientation: GraphOrientation,
): View {
	if (orientation === "tb") {
		const k = clamp(size.w / layout.width, PHONE_FIT_MIN, FIT_MAX);
		const w = size.w / k;
		const h = size.h / k;
		return {
			k,
			x: (layout.width - w) / 2,
			y:
				layout.height <= h
					? (layout.height - h) / 2
					: clamp(focus.y - h / 2, 0, layout.height - h),
		};
	}
	const k = clamp(
		Math.min(size.w / layout.width, size.h / layout.height),
		FIT_MIN,
		FIT_MAX,
	);
	const w = size.w / k;
	const h = size.h / k;
	return {
		k,
		x:
			layout.width <= w
				? (layout.width - w) / 2
				: clamp(focus.x - w / 2, 0, layout.width - w),
		y: layout.height <= h ? (layout.height - h) / 2 : 0,
	};
}

const STATE_TEXT: Record<GraphNode["state"], string> = {
	up: "online",
	down: "down",
	off: "offline",
	unknown: "unknown",
};

const cut = (text: string, max: number) =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** A curve from the edge of one node to the edge of the next, along the flow of the layout. */
function edgePath(
	a: GraphNode,
	b: GraphNode,
	orientation: GraphOrientation,
): string {
	if (orientation === "lr") {
		const x1 = a.x + NODE_W / 2;
		const x2 = b.x - NODE_W / 2;
		const mid = (x1 + x2) / 2;
		return `M${x1},${a.y} C${mid},${a.y} ${mid},${b.y} ${x2},${b.y}`;
	}
	const y1 = a.y + NODE_H / 2;
	const y2 = b.y - NODE_H / 2;
	const mid = (y1 + y2) / 2;
	return `M${a.x},${y1} C${a.x},${mid} ${b.x},${mid} ${b.x},${y2}`;
}

type Gesture = {
	id: string;
	cx: number;
	cy: number;
	ox: number;
	oy: number;
	/** The pointer went further than the slop. */
	moved: boolean;
	/** The node may be moved (the level allows it and it is not a `+N` node). */
	draggable: boolean;
};

/**
 * The Overview graph, own SVG: the pure layout of `graph-layout.ts` drawn with pan (drag the background), zoom (wheel, pinch, the
 * buttons) and draggable nodes whose position is saved on release. Names come from the network and are drawn as SVG text only.
 */
export function NetworkGraph({
	topology,
	positions,
	internet,
	embedded,
}: {
	topology: LanTopology;
	positions: LanGraphPositions;
	internet: "up" | "down" | "unknown";
	/** An Overview tile: this high, no toolbar, nothing saved (no moved nodes, no pan and zoom kept). */
	embedded?: { height: number };
}) {
	const go = useGo();
	const access = useAccess();
	const level = access?.levels?.network;
	// Without an access answer nothing is restricted (the server still decides).
	const canEdit =
		!embedded && (!access || level === undefined || level === "full");
	const height = embedded?.height ?? HEIGHT;
	const isEmbedded = embedded !== undefined;
	const toast = useToast();
	const setPosition = useSetPosition();
	const resetLayout = useResetLayout();

	const box = useRef<HTMLDivElement>(null);
	const svg = useRef<SVGSVGElement>(null);
	// Pan, zoom and the opened groups come back from the module store when the map is shown again.
	const stored = useRef(
		embedded
			? { ...graphViewStore.get(), view: null, expanded: new Set<string>() }
			: graphViewStore.get(),
	).current;
	const [size, setSize] = useState<Size>({ w: stored.width, h: height });
	const [view, setViewState] = useState<View | null>(stored.view);
	const [expanded, setExpandedState] = useState<ReadonlySet<string>>(
		stored.expanded,
	);
	const setView = (next: View | null) => {
		setViewState(next);
		if (!embedded) graphViewStore.set({ view: next });
	};
	const expand = (id: string) => {
		const next = new Set(expanded).add(id);
		setExpandedState(next);
		if (!embedded) graphViewStore.set({ expanded: next });
	};
	const [local, setLocal] = useState<LanGraphPositions>({});
	const [dragging, setDragging] = useState<{
		id: string;
		x: number;
		y: number;
	} | null>(null);
	const gesture = useRef<Gesture | null>(null);
	const pointers = useRef(new Map<number, { x: number; y: number }>());
	const pinch = useRef<number | null>(null);

	useEffect(() => {
		const el = box.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((entries) => {
			const w = entries.at(-1)?.contentRect.width;
			if (w) {
				setSize({ w, h: height });
				if (!isEmbedded) graphViewStore.set({ width: w });
			}
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [height, isEmbedded]);

	const orientation: GraphOrientation = size.w < NARROW_PX ? "tb" : "lr";
	// A new orientation starts from a fitted view (the restored view belongs to the orientation it was made in).
	const lastOrientation = useRef(orientation);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only a change of the orientation resets the view
	useEffect(() => {
		if (lastOrientation.current === orientation) return;
		lastOrientation.current = orientation;
		setView(null);
	}, [orientation]);

	const saved = useMemo(() => ({ ...positions, ...local }), [positions, local]);
	const layout = useMemo(
		() => layoutGraph(topology, { orientation, saved, expanded, internet }),
		[topology, orientation, saved, expanded, internet],
	);
	const nodes = useMemo(
		() =>
			dragging
				? layout.nodes.map((n) =>
						n.id === dragging.id ? { ...n, x: dragging.x, y: dragging.y } : n,
					)
				: layout.nodes,
		[layout.nodes, dragging],
	);
	const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

	const current: View =
		view ??
		fit(
			layout,
			size,
			orientation === "tb"
				? { x: byId.get("router")?.x ?? 0, y: byId.get("router")?.y ?? 0 }
				: { x: byId.get("internet")?.x ?? 0, y: 0 },
			orientation,
		);

	/** Zoom by `factor` keeping the drawing point under (px, py), given in px from the top left of the graph, where it is. */
	const zoomAt = (factor: number, px: number, py: number) => {
		const k = clamp(current.k * factor, MIN_K, MAX_K);
		const wx = current.x + px / current.k;
		const wy = current.y + py / current.k;
		setView({ k, x: wx - px / k, y: wy - py / k });
	};
	const origin = () => {
		const r = svg.current?.getBoundingClientRect();
		return { left: r?.left ?? 0, top: r?.top ?? 0 };
	};
	const zoomRef = useRef(zoomAt);
	zoomRef.current = zoomAt;
	useEffect(() => {
		const el = svg.current;
		if (!el) return;
		// Not passive: the page must not scroll while the wheel zooms the graph.
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			const r = el.getBoundingClientRect();
			zoomRef.current(
				Math.exp(-e.deltaY * 0.0015),
				e.clientX - r.left,
				e.clientY - r.top,
			);
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, []);

	const activate = (n: GraphNode) => {
		if (n.kind === "more") expand(n.id);
		else if (n.href) go(n.href);
	};

	const nodeDown = (e: PointerEvent<SVGGElement>, n: GraphNode) => {
		if (e.button !== 0) return;
		e.stopPropagation();
		gesture.current = {
			id: n.id,
			cx: e.clientX,
			cy: e.clientY,
			ox: n.x,
			oy: n.y,
			moved: false,
			draggable: canEdit && n.kind !== "more",
		};
		e.currentTarget.setPointerCapture?.(e.pointerId);
	};
	const nodeMove = (e: PointerEvent<SVGGElement>, n: GraphNode) => {
		const g = gesture.current;
		if (!g || g.id !== n.id) return;
		const dx = e.clientX - g.cx;
		const dy = e.clientY - g.cy;
		if (!g.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
		g.moved = true;
		if (g.draggable)
			setDragging({
				id: g.id,
				x: g.ox + dx / current.k,
				y: g.oy + dy / current.k,
			});
	};
	const nodeEnd = (e: PointerEvent<SVGGElement>, n: GraphNode) => {
		const g = gesture.current;
		gesture.current = null;
		e.currentTarget.releasePointerCapture?.(e.pointerId);
		if (!g || g.id !== n.id) return;
		if (!g.moved) {
			if (e.type === "pointerup") activate(n);
			return;
		}
		setDragging(null);
		if (!g.draggable || e.type !== "pointerup") return;
		const x = Math.round(g.ox + (e.clientX - g.cx) / current.k);
		const y = Math.round(g.oy + (e.clientY - g.cy) / current.k);
		setLocal((prev) => ({ ...prev, [g.id]: { x, y } }));
		setPosition.mutate(
			{ id: g.id, x, y },
			{
				onError: (cause) => {
					setLocal((prev) => {
						const { [g.id]: _lost, ...rest } = prev;
						return rest;
					});
					toast.error("Could not save the place of the node", cause);
				},
			},
		);
	};
	const nodeKey = (e: KeyboardEvent<SVGGElement>, n: GraphNode) => {
		if (e.key !== "Enter" && e.key !== " ") return;
		e.preventDefault();
		activate(n);
	};

	const bgDown = (e: PointerEvent<SVGSVGElement>) => {
		if (e.button !== 0) return;
		pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
		e.currentTarget.setPointerCapture?.(e.pointerId);
		if (pointers.current.size === 2) {
			const [a, b] = [...pointers.current.values()] as [
				{ x: number; y: number },
				{ x: number; y: number },
			];
			pinch.current = Math.hypot(a.x - b.x, a.y - b.y);
		}
	};
	const bgMove = (e: PointerEvent<SVGSVGElement>) => {
		const p = pointers.current.get(e.pointerId);
		if (!p) return;
		const next = { x: e.clientX, y: e.clientY };
		pointers.current.set(e.pointerId, next);
		if (pointers.current.size === 2 && pinch.current) {
			const [a, b] = [...pointers.current.values()] as [
				{ x: number; y: number },
				{ x: number; y: number },
			];
			const dist = Math.hypot(a.x - b.x, a.y - b.y);
			if (dist > 0) {
				const o = origin();
				zoomAt(
					dist / pinch.current,
					(a.x + b.x) / 2 - o.left,
					(a.y + b.y) / 2 - o.top,
				);
				pinch.current = dist;
			}
			return;
		}
		setView({
			k: current.k,
			x: current.x - (next.x - p.x) / current.k,
			y: current.y - (next.y - p.y) / current.k,
		});
	};
	const bgEnd = (e: PointerEvent<SVGSVGElement>) => {
		pointers.current.delete(e.pointerId);
		e.currentTarget.releasePointerCapture?.(e.pointerId);
		if (pointers.current.size < 2) pinch.current = null;
	};

	const reset = () => {
		setLocal({});
		resetLayout.mutate(undefined, {
			onSuccess: () => toast("Layout reset", { kind: "success" }),
			onError: (cause) => toast.error("Could not reset the layout", cause),
		});
	};

	return (
		<div className="net-graph" ref={box}>
			{embedded ? null : (
				<div className="net-graph-bar">
					<ul className="net-legend" aria-label="Lines on the map">
						<li>
							<span className="net-legend-line" aria-hidden="true" />
							Connected
						</li>
						<li>
							<span
								className="net-legend-line net-legend-blocked"
								aria-hidden="true"
							/>
							Cut off from the LAN
						</li>
					</ul>
					<div className="net-graph-tools">
						<Button
							size="sm"
							aria-label="Zoom in"
							onClick={() => zoomAt(1.25, size.w / 2, size.h / 2)}
						>
							+
						</Button>
						<Button
							size="sm"
							aria-label="Zoom out"
							onClick={() => zoomAt(0.8, size.w / 2, size.h / 2)}
						>
							−
						</Button>
						<Button size="sm" onClick={() => setView(null)}>
							Fit
						</Button>
						{canEdit ? (
							<Button size="sm" loading={resetLayout.isPending} onClick={reset}>
								Reset layout
							</Button>
						) : null}
					</div>
				</div>
			)}
			{/* biome-ignore lint/a11y/useSemanticElements: an SVG drawing is grouped by role, a fieldset is not one */}
			<svg
				ref={svg}
				className="net-graph-svg"
				role="group"
				aria-label="Network map"
				viewBox={`${current.x} ${current.y} ${size.w / current.k} ${size.h / current.k}`}
				preserveAspectRatio="xMinYMin meet"
				style={{ height }}
				onPointerDown={bgDown}
				onPointerMove={bgMove}
				onPointerUp={bgEnd}
				onPointerCancel={bgEnd}
			>
				<g className="net-graph-edges">
					{layout.edges.map((edge) => {
						const a = byId.get(edge.from);
						const b = byId.get(edge.to);
						if (!a || !b) return null;
						return (
							<path
								key={`${edge.from}>${edge.to}`}
								className={
									edge.blocked ? "net-edge net-edge-blocked" : "net-edge"
								}
								d={edgePath(a, b, orientation)}
							/>
						);
					})}
				</g>
				{nodes.map((n) => {
					const label = cut(n.label, 19);
					const sub = n.sub ? cut(n.sub, 23) : undefined;
					const interactive = Boolean(n.href) || n.kind === "more";
					return (
						// biome-ignore lint/a11y/useSemanticElements: an SVG group cannot be a link or a button element
						// biome-ignore lint/a11y/noStaticElementInteractions: the role is set from the node kind
						<g
							key={n.id}
							className={`net-node net-node-${n.kind} net-node-${n.state}`}
							data-node={n.id}
							data-x={n.x}
							data-y={n.y}
							transform={`translate(${n.x - NODE_W / 2},${n.y - NODE_H / 2})`}
							role={n.kind === "more" ? "button" : n.href ? "link" : "img"}
							tabIndex={0}
							aria-label={
								n.kind === "more"
									? `Show ${n.count} more`
									: `${n.label}${n.sub ? `, ${n.sub}` : ""}, ${STATE_TEXT[n.state]}`
							}
							style={{ cursor: interactive ? "pointer" : "default" }}
							onPointerDown={(e) => nodeDown(e, n)}
							onPointerMove={(e) => nodeMove(e, n)}
							onPointerUp={(e) => nodeEnd(e, n)}
							onPointerCancel={(e) => nodeEnd(e, n)}
							onKeyDown={(e) => nodeKey(e, n)}
							// A click without a pointer press: assistive technology.
							onClick={(e) => {
								if (e.detail === 0) activate(n);
							}}
						>
							{label !== n.label ? <title>{n.label}</title> : null}
							<rect
								className="net-node-box"
								width={NODE_W}
								height={NODE_H}
								rx={9}
							/>
							{n.kind === "more" ? (
								<text
									className="net-node-label"
									x={NODE_W / 2}
									y={NODE_H / 2 + 4}
									textAnchor="middle"
								>
									{n.label}
								</text>
							) : (
								<>
									<circle
										className="net-node-dot"
										cx={15}
										cy={NODE_H / 2}
										r={5}
									/>
									<text className="net-node-label" x={29} y={sub ? 19 : 26}>
										{label}
									</text>
									{sub ? (
										<text className="net-node-sub" x={29} y={34}>
											{sub}
										</text>
									) : null}
								</>
							)}
						</g>
					);
				})}
			</svg>
		</div>
	);
}
