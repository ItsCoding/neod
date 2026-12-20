import type { LanDevice, LanTopology } from "@neo/shared";

export type GraphNodeKind =
	| "internet"
	| "router"
	| "neo"
	| "segment"
	| "device"
	| "vm"
	| "docker"
	| "peer"
	| "more";

export type GraphNode = {
	id: string;
	kind: GraphNodeKind;
	label: string;
	sub?: string;
	state: "up" | "down" | "unknown" | "off";
	href?: string;
	/** The centre of the node. */
	x: number;
	y: number;
	/** For a `more` node: how many are folded into it. */
	count?: number;
};

export type GraphEdge = { from: string; to: string; blocked?: boolean };

export type GraphOrientation = "lr" | "tb";

export type GraphLayout = {
	nodes: GraphNode[];
	edges: GraphEdge[];
	width: number;
	height: number;
};

/** The drawn size of a node (the layout keeps its spacing above it). */
export const NODE_W = 150;
export const NODE_H = 44;
/** Distance between two levels (along the flow) and between two siblings (across it), per orientation. */
export const SPACING = {
	lr: { level: 230, sibling: 54 },
	tb: { level: 110, sibling: 170 },
} as const;
const PAD = 30;
/** A group with more members than this folds into its first `MAX_GROUP - 1` and a `+N` node. */
export const MAX_GROUP = 12;

type Tree = { node: GraphNode; edge?: { blocked?: boolean }; children: Tree[] };

/** Ids go into the position store: no whitespace or control characters, at most 80 characters. */
const idPart = (text: string): string =>
	text.replace(/[\s\p{Cc}]/gu, "_").slice(0, 70) || "_";

const byName = (a: { name: string }, b: { name: string }) =>
	a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

type Member = { tree: Tree; up: boolean; name: string };

/** Online first, then by name (plain code-unit order: the same on every machine). */
function sorted(members: Member[]): Member[] {
	return [...members].sort(
		(a, b) => Number(b.up) - Number(a.up) || byName(a, b),
	);
}

/** The members of one group, folded when there are too many and the group is not expanded. */
function folded(
	groupId: string,
	members: Member[],
	expanded: ReadonlySet<string>,
): Tree[] {
	const all = sorted(members);
	if (all.length <= MAX_GROUP || expanded.has(groupId))
		return all.map((m) => m.tree);
	const shown = all.slice(0, MAX_GROUP - 1).map((m) => m.tree);
	const hidden = all.length - shown.length;
	shown.push({
		node: {
			id: groupId,
			kind: "more",
			label: `+${hidden}`,
			sub: "show all",
			state: "unknown",
			x: 0,
			y: 0,
			count: hidden,
		},
		children: [],
	});
	return shown;
}

const deviceState = (d: LanDevice): GraphNode["state"] =>
	d.online ? "up" : d.lastSeen === null ? "unknown" : "off";

const deviceHref = (mac: string) =>
	`/network/devices/${encodeURIComponent(mac)}`;

function leaf(node: Omit<GraphNode, "x" | "y">): Tree {
	return { node: { ...node, x: 0, y: 0 }, children: [] };
}

/** Counts "1 machine" / "3 machines". */
const plural = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;

function buildTree(
	t: LanTopology,
	o: { expanded: ReadonlySet<string>; internet: GraphNode["state"] },
): Tree {
	const gatewayDevice =
		t.devices.find((d) => d.isGateway) ??
		(t.gateway?.mac
			? t.devices.find((d) => d.mac === t.gateway?.mac)
			: undefined);
	const vmMacs = new Set(
		[...t.inside.bridgedVms, ...t.inside.natVms].map((v) => v.mac),
	);

	// The LAN: everything but the router, neo itself and the machines that have a node of their own inside neo.
	const lan: Member[] = t.devices
		.filter(
			(d) =>
				d !== gatewayDevice &&
				!d.isGateway &&
				d.vm === null &&
				!vmMacs.has(d.mac) &&
				d.mac !== t.neo.mac,
		)
		.map((d) => ({
			up: d.online,
			name: d.displayName,
			tree: leaf({
				id: `device:${d.mac}`,
				kind: "device",
				label: d.displayName,
				sub: d.ipv4 ?? d.maker ?? undefined,
				state: deviceState(d),
				href: deviceHref(d.mac),
			}),
		}));

	const vmMembers = (refs: LanTopology["inside"]["bridgedVms"]): Member[] =>
		refs.map((v) => ({
			up: v.running,
			name: v.title,
			tree: leaf({
				id: `vm:${idPart(v.name)}`,
				kind: "vm",
				label: v.title,
				sub: v.ip ?? (v.running ? undefined : "stopped"),
				state: v.running ? "up" : "off",
				href: v.mac ? deviceHref(v.mac) : undefined,
			}),
		}));

	const segment = (
		id: string,
		label: string,
		members: Member[],
		moreId: string,
		state: GraphNode["state"],
	): Tree => ({
		node: {
			id,
			kind: "segment",
			label,
			sub: plural(members.length, "machine", "machines"),
			state,
			x: 0,
			y: 0,
		},
		children: folded(moreId, members, o.expanded),
	});

	const neoChildren: Tree[] = [];
	if (t.inside.bridgedVms.length > 0) {
		const members = vmMembers(t.inside.bridgedVms);
		neoChildren.push(
			segment(
				"seg:bridged",
				"Bridged machines",
				members,
				"more:bridged",
				members.some((m) => m.up) ? "up" : "off",
			),
		);
	}
	if (t.inside.natVms.length > 0) {
		const members = vmMembers(t.inside.natVms);
		neoChildren.push(
			segment(
				"seg:nat",
				"NAT machines",
				members,
				"more:nat",
				members.some((m) => m.up) ? "up" : "off",
			),
		);
	}
	const docker: Member[] = t.inside.docker.map((n) => ({
		up: n.containers > 0,
		name: n.network,
		tree: {
			...leaf({
				id: `docker:${idPart(n.network)}`,
				kind: "docker",
				label: n.network,
				sub: `${plural(n.containers, "container", "containers")}${n.lanBlocked ? " · ✗ LAN" : ""}`,
				state: n.containers > 0 ? "up" : "off",
			}),
			edge: n.lanBlocked ? { blocked: true } : {},
		},
	}));
	neoChildren.push(...folded("more:docker", docker, o.expanded));
	if (t.tailnet.length > 0) {
		const peers: Member[] = t.tailnet.map((p) => ({
			up: false,
			name: p.name,
			tree: leaf({
				id: `peer:${idPart(p.name)}`,
				kind: "peer",
				label: p.name,
				sub: p.ips[0],
				state: "unknown",
			}),
		}));
		neoChildren.push({
			node: {
				id: "seg:tailnet",
				kind: "segment",
				label: "Tailnet",
				sub: plural(peers.length, "peer", "peers"),
				state: "up",
				x: 0,
				y: 0,
			},
			children: folded("more:tailnet", peers, o.expanded),
		});
	}

	const neo: Tree = {
		node: {
			id: "neo",
			kind: "neo",
			label: t.neo.name,
			sub: t.neo.ip,
			state: "up",
			x: 0,
			y: 0,
		},
		children: neoChildren,
	};
	const router: Tree = {
		node: {
			id: "router",
			kind: "router",
			label: "Router",
			sub: t.gateway?.ip,
			state: gatewayDevice ? deviceState(gatewayDevice) : "unknown",
			href: gatewayDevice ? deviceHref(gatewayDevice.mac) : undefined,
			x: 0,
			y: 0,
		},
		children: [neo, ...folded("more:lan", lan, o.expanded)],
	};
	return {
		node: {
			id: "internet",
			kind: "internet",
			label: "Internet",
			state: o.internet,
			href: "/network/connectivity",
			x: 0,
			y: 0,
		},
		children: [router],
	};
}

/**
 * The tree layout of the Overview graph: Internet, the router, then the LAN devices and neo, and inside neo the VM segments, the
 * Docker networks and the Tailnet. Levels go along `orientation` (`lr`: left to right, `tb`: top to bottom), the members of a level
 * across it. A parent sits in the middle of its children. Positions in `saved` (and a device's own saved position) win over the
 * computed ones. Pure and deterministic: the same input gives the same output.
 */
export function layoutGraph(
	t: LanTopology,
	o: {
		orientation: GraphOrientation;
		saved: Record<string, { x: number; y: number }>;
		expanded: ReadonlySet<string>;
		internet: "up" | "down" | "unknown";
	},
): GraphLayout {
	const root = buildTree(t, o);
	const space = SPACING[o.orientation];
	const nodes: GraphNode[] = [];
	const edges: GraphEdge[] = [];
	const own = new Map<string, { x: number; y: number }>();
	for (const d of t.devices)
		if (d.graphX !== null && d.graphY !== null)
			own.set(`device:${d.mac}`, { x: d.graphX, y: d.graphY });

	let nextSlot = 0;
	const place = (tree: Tree, depth: number): number => {
		// Parents before children: the order is the reading and tab order.
		const index = nodes.length;
		nodes.push(tree.node);
		for (const c of tree.children)
			edges.push({
				from: tree.node.id,
				to: c.node.id,
				...(c.edge?.blocked ? { blocked: true } : {}),
			});
		const slots = tree.children.map((c) => place(c, depth + 1));
		const slot =
			slots.length === 0
				? nextSlot++
				: ((slots[0] as number) + (slots.at(-1) as number)) / 2;
		const along = PAD + NODE_W / 2 + depth * space.level;
		const across = PAD + NODE_H / 2 + slot * space.sibling;
		const computed =
			o.orientation === "lr"
				? { x: along, y: across }
				: { x: across, y: along };
		const at = o.saved[tree.node.id] ?? own.get(tree.node.id) ?? computed;
		nodes[index] = { ...tree.node, x: at.x, y: at.y };
		return slot;
	};
	place(root, 0);

	let width = 0;
	let height = 0;
	for (const n of nodes) {
		width = Math.max(width, n.x + NODE_W / 2 + PAD);
		height = Math.max(height, n.y + NODE_H / 2 + PAD);
	}
	return { nodes, edges, width, height };
}
