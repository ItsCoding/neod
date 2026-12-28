import type { MapNode } from "@neo/shared";
import { type Camera, clamp, frameOf, type Size, toScreen } from "./camera";
import {
	type Box,
	directionOf,
	type Label,
	placeLabels,
	short,
	type WantedLabel,
} from "./labels";
import { isMonth, type MapIndex, nameOf } from "./model";

// The drawing, ported from the approved mock: `drawPlan` works out what stands where and how bright (pure), `paint` puts
// it on the canvas. The places of the dots are the server's; nothing is laid out here. Text reaches the canvas through
// `fillText` only.

const RADIUS = {
	project: 11,
	page: 7,
	topic: 7,
	fact: 5.5,
	conversation: 4,
	group: 11,
};
const MONTH_RADIUS = 11;
/** With very many lines on screen they step back, so the dots stay readable. */
const MANY_LINES = 500;

const isBubble = (node: MapNode) => node.kind === "group";
/** A bubble's radius in the map's own units. */
const bubbleRadius = (node: MapNode) =>
	isMonth(node.id) ? MONTH_RADIUS : 22 + Math.sqrt(node.count ?? 0) * 2;

/** The view that shows all of these dots. */
export function fitDots(
	index: MapIndex,
	nodes: readonly MapNode[],
	size: Size,
	maxK = 2,
): Camera | null {
	return frameOf(
		nodes.map((n) => ({
			x: n.x,
			y: n.y,
			r: isBubble(n) ? bubbleRadius(n) + 6 : 12,
		})),
		size,
		// room for the buttons and the line about groups
		{ min: 120, maxK, top: index.map.grouped ? 62 : 36 },
	);
}

export interface Scene {
	index: MapIndex;
	selected: string | null;
	/** The dot under the pointer. */
	hover: string | null;
	/** The bubble the arrows stand on. */
	ring: string | null;
	/** The results of a search among the dots; null where there is no search. */
	results: ReadonlySet<string> | null;
	/** How many results each bubble holds. */
	inside: ReadonlyMap<string, number>;
}

export interface Viewport {
	cam: Camera;
	size: Size;
	measure(text: string, strong: boolean): number;
	/** What lies over the drawing: no name goes there. */
	reserved: readonly Box[];
	/** Where a dot is on its way, while things move. */
	at?(id: string): { x: number; y: number; a: number } | undefined;
}

export interface DrawnNode {
	node: MapNode;
	x: number;
	y: number;
	r: number;
	alpha: number;
	/** A result of the search. */
	lit: boolean;
	/** The words in a bubble. */
	text: string | null;
	selected: boolean;
	/** The arrows stand on it, or it holds results. */
	ring: boolean;
}
export interface DrawnEdge {
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	alpha: number;
	width: number;
	/** A line of the chosen dot. */
	hot: boolean;
}
export interface DrawPlan {
	edges: DrawnEdge[];
	nodes: DrawnNode[];
	labels: (Label & { alpha: number })[];
	k: number;
}

export function drawPlan(scene: Scene, view: Viewport): DrawPlan {
	const { index, selected, results, inside } = scene;
	const { cam, size } = view;
	const near = selected ? index.near.get(selected) : undefined;
	const searching = results !== null;
	const hits = (results?.size ?? 0) + inside.size;
	const resultProjects = new Set<string | null>();
	for (const id of results ?? [])
		resultProjects.add(index.byId.get(id)?.project ?? null);
	for (const id of inside.keys())
		resultProjects.add(index.byId.get(id)?.project ?? null);
	const small = size.w < 500;
	const scale = clamp(Math.sqrt(cam.k), 0.5, 1.5);

	function alphaOf(node: MapNode): number {
		const linked = selected === node.id || near?.has(node.id);
		if (isBubble(node)) {
			if (selected) return linked ? 1 : 0.35;
			if (searching) return inside.has(node.id) ? 1 : 0.25;
			return 1;
		}
		if (selected)
			return linked
				? 1
				: results?.has(node.id)
					? 0.55
					: node.kind === "project"
						? 0.4
						: 0.16;
		if (searching) {
			if (results.has(node.id)) return 1;
			if (node.kind === "project")
				return resultProjects.has(node.project) ? 0.8 : 0.3;
			return hits ? 0.24 : 0.34;
		}
		if (node.old || node.replaced) return 0.55;
		return node.kind === "conversation" ? 0.85 : 1;
	}

	// every dot's place on the screen, those outside too: a line may lead there
	const drawn = new Map<string, DrawnNode>();
	for (const node of index.map.nodes) {
		const moving = view.at?.(node.id);
		const [x, y] = toScreen(
			cam,
			size,
			moving?.x ?? node.x,
			moving?.y ?? node.y,
		);
		const lit = !!results?.has(node.id) && (!selected || selected === node.id);
		const found = inside.get(node.id) ?? 0;
		const bubble = isBubble(node);
		const r = bubble
			? isMonth(node.id)
				? clamp(MONTH_RADIUS * cam.k, 6, 16)
				: clamp(bubbleRadius(node) * cam.k, 13, 90)
			: RADIUS[node.kind] * scale * (results?.has(node.id) ? 1.35 : 1);
		drawn.set(node.id, {
			node,
			x,
			y,
			r,
			alpha: alphaOf(node) * (moving?.a ?? 1),
			lit,
			text: bubble
				? found
					? `${found} found`
					: (node.count ?? 0).toLocaleString("en-GB")
				: null,
			selected: selected === node.id,
			ring: scene.ring === node.id || found > 0,
		});
	}

	const faint = index.map.lines.length > MANY_LINES ? 0.45 : 1;
	const edges: DrawnEdge[] = [];
	for (const [from, to, count] of index.map.lines) {
		const a = drawn.get(from);
		const b = drawn.get(to);
		if (!a || !b) continue;
		if (
			(a.x < 0 && b.x < 0) ||
			(a.x > size.w && b.x > size.w) ||
			(a.y < 0 && b.y < 0) ||
			(a.y > size.h && b.y > size.h)
		)
			continue;
		// what a topic links across projects is said by its lines, not by where it stands
		const across = [a.node, b.node].some(
			(n) => n.kind === "topic" && !n.project,
		);
		const belongs =
			!across &&
			(a.node.kind === "project" ||
				b.node.kind === "project" ||
				isBubble(a.node) ||
				isBubble(b.node));
		let alpha = (belongs ? 0.13 : 0.4) * faint;
		if (isMonth(from) || isMonth(to)) alpha = 0.035;
		let width =
			isBubble(a.node) || isBubble(b.node)
				? Math.min(6, 0.8 + Math.log2(count + 1) * 0.6)
				: 1;
		const hot = selected === from || selected === to;
		if (selected) {
			alpha = hot ? 0.95 : 0.05;
			if (hot) width = Math.max(1.6, width);
		} else if (searching)
			alpha = results.has(from) && results.has(to) ? 0.75 : 0.07;
		edges.push({
			x1: a.x,
			y1: a.y,
			x2: b.x,
			y2: b.y,
			alpha:
				alpha * Math.min(1, Math.min(a.alpha, b.alpha) * 4 + (hot ? 1 : 0)),
			width,
			hot,
		});
	}

	// where the dots of each project end, at the top and at the bottom
	const spread = new Map<string, { top: number; bottom: number }>();
	for (const d of drawn.values()) {
		const project = d.node.project;
		if (!project || d.alpha < 0.3) continue;
		const have = spread.get(project);
		if (!have) spread.set(project, { top: d.y - d.r, bottom: d.y + d.r });
		else {
			have.top = Math.min(have.top, d.y - d.r);
			have.bottom = Math.max(have.bottom, d.y + d.r);
		}
	}

	const nodes: DrawnNode[] = [];
	const wanted: WantedLabel[] = [];
	const dots: { id: string; box: Box }[] = [];
	for (const d of drawn.values()) {
		const reach = d.r + 30;
		if (
			d.x < -reach ||
			d.y < -reach ||
			d.x > size.w + reach ||
			d.y > size.h + reach
		)
			continue;
		nodes.push(d);
		const { node } = d;
		if (d.alpha > 0.45) {
			const r =
				d.r +
				(d.selected ? 8 : node.kind === "project" || node.doubt ? 4.5 : 1.5);
			dots.push({ id: node.id, box: [d.x - r, d.y - r, d.x + r, d.y + r] });
		}
		if (d.alpha < 0.3) continue;
		let rank = 0;
		if (isBubble(node)) rank = isMonth(node.id) ? 75 : 90;
		else if (d.selected) rank = 100;
		else if (scene.hover === node.id) rank = 99;
		else if (node.kind === "project") rank = 80;
		else if (near?.has(node.id)) rank = 70;
		else if (results?.has(node.id) && !selected)
			rank =
				node.kind === "page" ? 62 : results.size <= 12 || cam.k > 1.4 ? 55 : 0;
		else if (!searching && !selected && node.kind === "topic" && cam.k > 0.25)
			rank = 42;
		else if (!searching && !selected && node.kind === "page" && cam.k > 0.45)
			rank = 40;
		else if (!searching && !selected && cam.k > 2.1) rank = 20;
		if (!rank) continue;
		const all = node.kind === "project" ? spread.get(node.id) : undefined;
		wanted.push({
			...(all
				? {
						also: [
							[d.x, all.top - 6],
							[d.x, all.bottom + 14],
						] as const,
					}
				: {}),
			id: node.id,
			rank,
			// shortened when it is placed
			text: short(nameOf(node), rank >= 99 ? 40 : small ? 20 : 28),
			x: d.x,
			y: d.y,
			r: d.r + (d.selected ? 8 : 4),
		});
	}

	const labels = placeLabels(
		wanted,
		dots,
		view.reserved,
		size,
		view.measure,
		small ? 16 : 44,
	).map((label) => ({
		...label,
		alpha: Math.min(1, (drawn.get(label.id)?.alpha ?? 1) * 1.2),
	}));
	return { edges, nodes, labels, k: cam.k };
}

/** The dot or bubble at a place of the screen. A dot wins over the bubble it lies on. */
export function hitTest(
	plan: DrawPlan,
	px: number,
	py: number,
	small: boolean,
): MapNode | null {
	let best: MapNode | null = null;
	let score = Number.POSITIVE_INFINITY;
	for (const { node, x, y, r, alpha } of plan.nodes) {
		if (alpha < 0.05) continue;
		const d = Math.hypot(x - px, y - py);
		const bubble = isBubble(node);
		if (d > (bubble ? r + 4 : Math.max(small ? 16 : 10, r + 4))) continue;
		const s = d - (bubble ? 0 : 1000);
		if (s < score) {
			best = node;
			score = s;
		}
	}
	return best;
}

export interface Palette {
	bg: string;
	fg: string;
	fg2: string;
	fg3: string;
	line: string;
	surface: string;
	accent: string;
	warn: string;
	project: string;
	page: string;
	topic: string;
	fact: string;
	conversation: string;
	group: string;
}

/** The theme's colours as the stylesheet of the map names them. */
export function readPalette(host: Element): Palette {
	const style = getComputedStyle(host);
	const v = (name: string) => style.getPropertyValue(name).trim();
	return {
		bg: v("--map-bg"),
		fg: v("--fg"),
		fg2: v("--fg-2"),
		fg3: v("--fg-3"),
		line: v("--line-2"),
		surface: v("--surface-2"),
		accent: v("--accent"),
		warn: v("--warn"),
		project: v("--fg"),
		page: v("--map-page"),
		topic: v("--map-topic"),
		fact: v("--map-fact"),
		conversation: v("--map-conv"),
		group: v("--fg-3"),
	};
}

export const labelFont = (family: string, strong: boolean) =>
	`${strong ? 600 : 400} ${strong ? 12.5 : 11.5}px ${family}`;

export function paint(
	ctx: CanvasRenderingContext2D,
	plan: DrawPlan,
	palette: Palette,
	family: string,
	size: Size,
): void {
	const circle = (x: number, y: number, r: number) => {
		ctx.beginPath();
		ctx.arc(x, y, r, 0, Math.PI * 2);
	};
	const stroke = (colour: string, width: number, dash: number[] = []) => {
		ctx.setLineDash(dash);
		ctx.strokeStyle = colour;
		ctx.lineWidth = width;
		ctx.stroke();
		ctx.setLineDash([]);
	};
	ctx.clearRect(0, 0, size.w, size.h);

	for (const e of plan.edges) {
		ctx.globalAlpha = e.alpha;
		ctx.beginPath();
		ctx.moveTo(e.x1, e.y1);
		ctx.lineTo(e.x2, e.y2);
		stroke(e.hot ? palette.accent : palette.fg3, e.width);
	}

	const shape = (kind: MapNode["kind"], x: number, y: number, r: number) => {
		ctx.beginPath();
		if (kind === "page") {
			const s = r * 1.8;
			ctx.roundRect?.(x - s / 2, y - s / 2, s, s, s * 0.22);
		} else if (kind === "topic") {
			ctx.moveTo(x, y - r * 1.25);
			ctx.lineTo(x + r * 1.25, y + r * 0.95);
			ctx.lineTo(x - r * 1.25, y + r * 0.95);
			ctx.closePath();
		} else if (kind === "fact") {
			ctx.moveTo(x, y - r * 1.2);
			ctx.lineTo(x + r * 1.2, y);
			ctx.lineTo(x, y + r * 1.2);
			ctx.lineTo(x - r * 1.2, y);
			ctx.closePath();
		} else ctx.arc(x, y, r, 0, Math.PI * 2);
	};

	for (const d of plan.nodes) {
		if (d.node.kind !== "group") continue;
		ctx.globalAlpha = d.alpha;
		circle(d.x, d.y, d.r);
		ctx.fillStyle = palette.surface;
		ctx.fill();
		stroke(palette.group, clamp(d.r * 0.13, 1.5, 5));
		if (d.ring) {
			circle(d.x, d.y, d.r + 6);
			stroke(palette.accent, 2);
		}
		if (d.r > 8 && d.text) {
			ctx.fillStyle = palette.fg;
			ctx.font = `600 ${Math.round(d.r > 32 ? 16 : clamp(d.r * 0.55, 9, 11.5))}px ${family}`;
			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			ctx.fillText(d.text, d.x, d.y);
			ctx.textBaseline = "alphabetic";
		}
	}

	const singles = plan.nodes
		.filter((d) => d.node.kind !== "group")
		.sort((a, b) => a.alpha - b.alpha);
	for (const { node, x, y, r, alpha, lit, selected } of singles) {
		ctx.globalAlpha = alpha;
		if (lit) {
			ctx.globalAlpha = alpha * 0.22;
			ctx.fillStyle = palette.accent;
			circle(x, y, r + 6);
			ctx.fill();
			ctx.globalAlpha = alpha;
		}
		shape(node.kind, x, y, r);
		if (node.replaced) {
			ctx.fillStyle = palette.bg;
			ctx.fill();
			stroke(palette.fg3, 1.4, node.wrong ? [] : [2.5, 2]);
			if (node.wrong) {
				ctx.beginPath();
				ctx.moveTo(x - r, y - r);
				ctx.lineTo(x + r, y + r);
				stroke(palette.fg3, 1.4);
			}
		} else {
			ctx.fillStyle = palette[node.kind];
			ctx.fill();
		}
		if (node.kind === "project") {
			circle(x, y, r + 3.5);
			stroke(palette.fg3, 1.2);
		}
		if (node.doubt) {
			circle(x, y, r + 4);
			stroke(palette.warn, 1.8);
			if (plan.k > 0.75 || selected) {
				ctx.fillStyle = palette.warn;
				ctx.font = `700 ${Math.round(9 + r / 2)}px ${family}`;
				ctx.textAlign = "left";
				ctx.fillText("?", x + r + 4, y - r - 1);
			}
		}
		if (selected) {
			ctx.globalAlpha = 1;
			circle(x, y, r + (node.kind === "project" ? 8 : 7));
			stroke(palette.accent, 2);
		}
	}

	ctx.textAlign = "center";
	ctx.lineJoin = "round";
	// plates last, so that nothing is written across them
	for (const label of [...plan.labels].sort(
		(a, b) => Number(a.plate) - Number(b.plate),
	)) {
		const [x0, y0, x1, y1] = label.box;
		ctx.globalAlpha = label.alpha;
		if (label.plate) {
			ctx.fillStyle = palette.surface;
			ctx.fillRect(x0 - 2, y0 - 2, x1 - x0 + 4, y1 - y0 + 4);
		}
		ctx.save();
		// nothing a name is made of reaches beyond its own box
		ctx.beginPath();
		ctx.rect(x0 - 2, y0 - 3, x1 - x0 + 4, y1 - y0 + 6);
		ctx.clip();
		ctx.font = labelFont(family, label.strong);
		ctx.direction = directionOf(label.text);
		ctx.lineWidth = 3.5;
		ctx.strokeStyle = label.plate ? palette.surface : palette.bg;
		ctx.strokeText(label.text, label.x, label.y);
		ctx.fillStyle = label.strong ? palette.fg : palette.fg2;
		ctx.fillText(label.text, label.x, label.y);
		ctx.restore();
	}
	ctx.globalAlpha = 1;
}
