import type {
	FlowDiagramLink,
	FlowDiagramNode,
	FlowQueryResult,
	FlowScope,
} from "@neo/shared";
import { type Filters, SCOPE_CHIPS } from "./filters";

// The traffic map: inbound sources, then the owners, then where they send. The layout is hand-written (no library): three columns,
// every node as tall as the square root of its traffic, links as ribbons between them. Square roots keep the small flows visible.

export type SkNode = FlowDiagramNode & {
	x: number;
	y: number;
	w: number;
	h: number;
	/** The vertical middle. */
	c: number;
	/** The sum of the square-root widths of the links in and out. */
	sqIn: number;
	sqOut: number;
};

export type SkLink = FlowDiagramLink & {
	dir: "in" | "out";
	/** Square root of bytes. */
	sq: number;
	/** The ribbon's width. */
	lw: number;
	x0: number;
	y0: number;
	x1: number;
	y1: number;
	/** The SVG path of the ribbon's centre line. */
	d: string;
};

export type SkLayout = {
	nodes: SkNode[];
	links: SkLink[];
	width: number;
	height: number;
	/** The x of each column's bar or box, and the owner box's width. */
	xSource: number;
	xOwner: number;
	xGroup: number;
	ownerW: number;
	barW: number;
	top: number;
};

const GAP = 9;
const H_MAX = 392;
const TOP = 26;
const BAR_W = 8;

/**
 * Lays the diagram out in `width` pixels. `small` narrows the label gutters (a narrow tab). The three columns never overlap, and a
 * link is never narrower than 1.2 px and never wider than a link with more bytes.
 */
export function layoutSankey(
	diagram: FlowQueryResult["diagram"],
	width: number,
	small: boolean,
): SkLayout {
	const labelW = small ? 150 : 210;
	const ownerW = small ? 116 : 150;
	const byId = new Map<string, SkNode>();
	const col = (c: FlowDiagramNode["column"]) =>
		diagram.nodes
			.filter((n) => n.column === c)
			.sort((a, b) => b.bytes - a.bytes)
			.map((n): SkNode => {
				const node = { ...n, x: 0, y: 0, w: 0, h: 0, c: 0, sqIn: 0, sqOut: 0 };
				byId.set(n.id, node);
				return node;
			});
	const sources = col("source");
	const owners = col("owner");
	const groups = col("group");

	const links: SkLink[] = diagram.links
		.filter((l) => byId.has(l.source) && byId.has(l.target) && l.bytes > 0)
		.map((l) => {
			const from = byId.get(l.source) as SkNode;
			return {
				...l,
				dir: from.column === "source" ? "in" : "out",
				sq: Math.sqrt(l.bytes),
				lw: 0,
				x0: 0,
				y0: 0,
				x1: 0,
				y1: 0,
				d: "",
			} satisfies SkLink;
		});
	for (const l of links) {
		(byId.get(l.source) as SkNode).sqOut += l.sq;
		(byId.get(l.target) as SkNode).sqIn += l.sq;
	}

	// one scale for the three columns: the tightest column decides how many pixels a unit of square root gets
	const sum = (a: SkNode[], f: (n: SkNode) => number) =>
		a.reduce((s, n) => s + f(n), 0);
	const scales = [
		[sources, (n: SkNode) => n.sqOut],
		[groups, (n: SkNode) => n.sqIn],
		[owners, (n: SkNode) => Math.max(n.sqIn, n.sqOut)],
	] as const;
	const ks = scales.map(([arr, f]) => {
		const s = sum(arr as SkNode[], f);
		return s > 0 ? (H_MAX - GAP * Math.max(0, arr.length - 1)) / s : 99;
	});
	// no floor: with gigabytes of traffic a pixel is worth thousands of square-root bytes, and a floor would make the map miles tall
	const k = Math.min(24, ...ks);
	for (const n of sources) n.h = Math.max(26, k * n.sqOut);
	for (const n of groups) n.h = Math.max(26, k * n.sqIn);
	for (const n of owners) n.h = Math.max(38, k * Math.max(n.sqIn, n.sqOut));

	const total = (a: SkNode[]) =>
		sum(a, (n) => n.h) + GAP * Math.max(0, a.length - 1);
	const inner = Math.max(total(sources), total(groups), total(owners));
	const xSource = labelW;
	const xOwner = (width - ownerW) / 2;
	const xGroup = width - labelW - BAR_W;
	for (const [arr, x, w] of [
		[sources, xSource, BAR_W],
		[owners, xOwner, ownerW],
		[groups, xGroup, BAR_W],
	] as const) {
		let y = TOP + (inner - total(arr)) / 2;
		for (const n of arr) {
			n.x = x;
			n.w = w;
			n.y = y;
			n.c = y + n.h / 2;
			y += n.h + GAP;
		}
	}

	// ribbons: on each side of a node they are stacked in the order of their other end, so they do not cross needlessly
	const sides = new Map<string, { in: SkLink[]; out: SkLink[] }>();
	for (const n of byId.values()) sides.set(n.id, { in: [], out: [] });
	for (const l of links) {
		sides.get(l.source)?.out.push(l);
		sides.get(l.target)?.in.push(l);
	}
	for (const [id, s] of sides) {
		const n = byId.get(id) as SkNode;
		for (const side of ["in", "out"] as const) {
			const list = s[side].sort(
				(a, b) =>
					(byId.get(side === "in" ? a.source : a.target) as SkNode).c -
					(byId.get(side === "in" ? b.source : b.target) as SkNode).c,
			);
			const used = list.reduce((acc, l) => acc + k * l.sq, 0);
			let y = n.y + (n.h - used) / 2;
			for (const l of list) {
				l.lw = Math.max(1.2, k * l.sq);
				if (side === "out") l.y0 = y + l.lw / 2;
				else l.y1 = y + l.lw / 2;
				y += k * l.sq;
			}
		}
	}
	for (const l of links) {
		const a = byId.get(l.source) as SkNode;
		const b = byId.get(l.target) as SkNode;
		l.x0 = a.column === "source" ? xSource + BAR_W : xOwner + ownerW;
		l.x1 = b.column === "group" ? xGroup : xOwner;
		const mx = (l.x0 + l.x1) / 2;
		l.d = `M${l.x0},${l.y0} C${mx},${l.y0} ${mx},${l.y1} ${l.x1},${l.y1}`;
	}

	return {
		nodes: [...sources, ...owners, ...groups],
		links,
		width,
		height: inner + TOP + 6,
		xSource,
		xOwner,
		xGroup,
		ownerW,
		barW: BAR_W,
		top: TOP,
	};
}

const ALL_SCOPES: FlowScope[] = SCOPE_CHIPS.map(([s]) => s);
const sameScopes = (a: readonly FlowScope[], b: readonly FlowScope[]) =>
	a.length === b.length && a.every((s) => b.includes(s));

/** The label of a group node: the part of `group:<scope>:<label>` after the scope. */
export function groupLabel(id: string): string {
	const rest = id.slice("group:".length);
	return rest.slice(rest.indexOf(":") + 1);
}

/**
 * What a click on a node asks of the page, as a change to the filters. Clicking the same thing again undoes it.
 * - an owner: show only that owner;
 * - a source on the left (who came in): the inbound flows of that scope;
 * - a group on the right (where it went): the outbound flows of that scope, and for the internet the organisation or the country.
 */
export function filterFor(node: FlowDiagramNode, f: Filters): Partial<Filters> {
	if (node.column === "owner" && node.owner)
		return {
			owners:
				f.owners.length === 1 && f.owners[0] === node.owner ? [] : [node.owner],
		};
	if (node.column === "source") {
		const scope = node.id.slice("source:".length) as FlowScope;
		if (!ALL_SCOPES.includes(scope)) return {};
		return f.dir === "in" && sameScopes(f.scopes, [scope])
			? { dir: "both", scopes: [...ALL_SCOPES] }
			: { dir: "in", scopes: [scope] };
	}
	if (node.column === "group") {
		if (node.id === "group:other") return {};
		const scope = node.id.split(":")[1] as FlowScope;
		if (scope === "internet") {
			// the organisation or the country of the group as a filter of its own: a free-text search of two letters would also
			// match every name that contains them. A group with neither ("Other internet") has nothing to filter by.
			if (!node.by) return {};
			const label = groupLabel(node.id);
			const on = node.by === "asOrg" ? f.org === label : f.country === label;
			if (on && f.dir === "out") return { org: "", country: "", dir: "both" };
			return node.by === "asOrg"
				? { org: label, country: "", dir: "out" }
				: { org: "", country: label, dir: "out" };
		}
		if (!ALL_SCOPES.includes(scope)) return {};
		return f.dir === "out" && sameScopes(f.scopes, [scope])
			? { dir: "both", scopes: [...ALL_SCOPES] }
			: { dir: "out", scopes: [scope] };
	}
	return {};
}

/** The nodes and links on the path of a node or a link: the thing itself and what it touches. */
export function pathOf(
	layout: SkLayout,
	hit: { node: string } | { link: number },
): { nodes: Set<string>; links: Set<number> } {
	const nodes = new Set<string>();
	const links = new Set<number>();
	if ("link" in hit) {
		const l = layout.links[hit.link];
		if (l) {
			nodes.add(l.source);
			nodes.add(l.target);
			links.add(hit.link);
		}
	} else {
		nodes.add(hit.node);
		layout.links.forEach((l, i) => {
			if (l.source === hit.node || l.target === hit.node) {
				nodes.add(l.source);
				nodes.add(l.target);
				links.add(i);
			}
		});
	}
	return { nodes, links };
}

export type OwnerBar = {
	node: SkNode;
	inBytes: number;
	outBytes: number;
	/** The widths of the two bars, 0 to 100, on a square-root scale shared by all owners. */
	inPct: number;
	outPct: number;
	sources: number;
	tops: string[];
};

/** The phone's version of the map: one diverging bar per owner, inbound to the left and outbound to the right. */
export function ownerBars(diagram: FlowQueryResult["diagram"]): OwnerBar[] {
	const layout = layoutSankey(diagram, 760, true);
	const label = new Map(layout.nodes.map((n) => [n.id, n.label]));
	const bars = layout.nodes
		.filter((n) => n.column === "owner")
		.map((node) => {
			const inLinks = layout.links.filter((l) => l.target === node.id);
			const outLinks = layout.links
				.filter((l) => l.source === node.id)
				.sort((a, b) => b.bytes - a.bytes);
			return {
				node,
				inBytes: inLinks.reduce((s, l) => s + l.bytes, 0),
				outBytes: outLinks.reduce((s, l) => s + l.bytes, 0),
				sources: inLinks.length,
				tops: outLinks.slice(0, 2).map((l) => label.get(l.target) ?? l.target),
			};
		});
	const max =
		Math.max(
			...bars.map((b) => Math.max(Math.sqrt(b.inBytes), Math.sqrt(b.outBytes))),
			0,
		) || 1;
	return bars.map((b) => ({
		...b,
		inPct: (Math.sqrt(b.inBytes) / max) * 100,
		outPct: (Math.sqrt(b.outBytes) / max) * 100,
	}));
}
