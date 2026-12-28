import {
	type MapKind,
	type MapNode,
	type MemoryMap,
	memoryFactTold,
} from "@neo/shared";
import type { BadgeKind } from "@/components/ui/badge";
import { formatDate } from "@/lib/format";
import { LEVELS } from "../facts-model";
import { visible } from "../safe-text";

// What the map and its list work out from the answer of neod. No React and no drawing here.

export type ItemKind = Exclude<MapKind, "group">;

export const KIND_WORDS: Record<MapKind, string> = {
	project: "Project",
	page: "Page",
	topic: "Topic",
	fact: "Fact",
	conversation: "Conversation",
	group: "Group",
};
export const OPEN_WORDS: Record<ItemKind, string> = {
	project: "Open the project",
	page: "Open the page",
	topic: "Open the topic",
	fact: "Open the fact",
	conversation: "Open the conversation",
};
/** The kinds a filter turns on and off, in the order the list has them. */
export const FILTERED = [
	{ kind: "page", title: "Pages" },
	{ kind: "topic", title: "Topics" },
	{ kind: "fact", title: "Facts" },
	{ kind: "conversation", title: "Conversations" },
] as const;

/** A name as one line of text: what draws nothing is shown, line breaks are spaces. */
export const oneLine = (text: string): string =>
	visible(text).replace(/\s+/g, " ").trim();

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
export const isMonth = (id: string) => id.startsWith("m_");

export function nameOf(node: MapNode): string {
	if (node.kind === "group" && isMonth(node.id)) {
		const month = MONTHS[Number(node.label.slice(5, 7)) - 1];
		if (month) return `${month} ${node.label.slice(0, 4)}`;
	}
	const name = oneLine(node.label);
	if (name) return name;
	return node.kind === "group" ? "No project" : "Untitled";
}

export interface Tag {
	text: string;
	badge: BadgeKind;
}

export function badges(node: MapNode): Tag[] {
	const tags: Tag[] = [];
	const add = (text: string, badge: BadgeKind) => tags.push({ text, badge });
	if (node.kind === "fact" && node.level) {
		const level =
			LEVELS[
				memoryFactTold(node.level) ? "said" : (node.level as "seen" | "guess")
			];
		add(level.label, level.badge);
		// "You said" alone does not say whether it was ever confirmed
		if (node.level === "said" && !node.replaced)
			add("Not confirmed", "neutral");
	}
	if (node.replaced)
		if (node.wrong) add("Wrong", "error");
		else add("Replaced", "neutral");
	if (node.old) add("Old", "outline");
	if (node.doubt) add("Check this", "warn");
	return tags;
}

export function stateLine(node: MapNode): string {
	if (node.replaced)
		return node.wrong
			? "You said this is wrong. It is not used any more."
			: "A newer fact replaced it.";
	if (node.doubt) return "Something else does not agree with it.";
	if (node.old)
		return node.date === undefined
			? "Nothing has confirmed it for a long time."
			: `Last said on ${formatDate(node.date)}. Nothing has confirmed it since.`;
	return "";
}

/** Where "open" goes; null for a bubble, and for a page whose note is not named. Ids only, never a name. */
export function hrefOf(node: MapNode): string | null {
	const id = encodeURIComponent(node.id);
	switch (node.kind) {
		case "project":
			return `/memory/projects/${id}`;
		case "topic":
			return `/memory/topics/${id}`;
		case "fact":
			return `/memory/facts/${id}`;
		case "conversation":
			return `/memory/c/${id}`;
		case "page":
			return node.note ? `/notes/${encodeURIComponent(node.note)}` : null;
		default:
			return null;
	}
}

export interface MapIndex {
	map: MemoryMap;
	byId: ReadonlyMap<string, MapNode>;
	/** An item and the ones it has a line to, with how many lines each stands for. */
	near: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

export function indexMap(map: MemoryMap): MapIndex {
	const byId = new Map(map.nodes.map((n) => [n.id, n]));
	const near = new Map<string, Map<string, number>>();
	const link = (from: string, to: string, count: number) => {
		const have = near.get(from);
		if (have) have.set(to, (have.get(to) ?? 0) + count);
		else near.set(from, new Map([[to, count]]));
	};
	for (const [a, b, count] of map.lines) {
		if (!byId.has(a) || !byId.has(b)) continue;
		link(a, b, count);
		link(b, a, count);
	}
	return { map, byId, near };
}

const ORDER: Record<MapKind, number> = {
	project: 0,
	group: 1,
	page: 2,
	topic: 3,
	fact: 4,
	conversation: 5,
};

export interface Linked {
	node: MapNode;
	count: number;
}

export function linkedOf(index: MapIndex, id: string): Linked[] {
	return [...(index.near.get(id) ?? [])]
		.map(([to, count]) => ({ node: index.byId.get(to) as MapNode, count }))
		.sort(
			(a, b) =>
				ORDER[a.node.kind] - ORDER[b.node.kind] ||
				nameOf(a.node).localeCompare(nameOf(b.node)),
		);
}

/** How many dots there are, those in bubbles too, and of how many projects. */
export function counts(map: MemoryMap): { items: number; projects: number } {
	let items = 0;
	const projects = new Set<string>();
	for (const node of map.nodes) {
		if (node.project) projects.add(node.project);
		if (node.kind === "group") items += node.count ?? 0;
		else if (node.kind !== "project") items++;
	}
	return { items, projects: projects.size };
}

/** The section of the list a node is in: its project's, that of the topics across projects, or that of no project. */
export const sectionKey = (node: MapNode): string =>
	node.project ?? (node.kind === "topic" ? "shared" : "none");

/** A project of the list; `key` is "shared" for topics of several, "none" for what has no project. */
export interface Section {
	key: string;
	name: string;
	total: number;
	/** The bubble of a project that is closed; then there is nothing else in it. */
	group: MapNode | null;
	projectNode: MapNode | null;
	kinds: { kind: ItemKind; title: string; items: MapNode[] }[];
	/** The month bubbles of an open project, newest first. */
	months: MapNode[];
}

const newest = (a: MapNode, b: MapNode) => (b.date ?? 0) - (a.date ?? 0);

export function sectionsOf(index: MapIndex): Section[] {
	const of = new Map<string, MapNode[]>();
	for (const node of index.map.nodes) {
		const key = sectionKey(node);
		const have = of.get(key);
		if (have) have.push(node);
		else of.set(key, [node]);
	}
	// topics across projects come first, what has no project last
	const rank = (key: string) => (key === "shared" ? 0 : key === "none" ? 2 : 1);
	const sorted = [...of].sort(([a], [b]) => rank(a) - rank(b));
	return sorted.map(([key, nodes]) => {
		const projectNode = nodes.find((n) => n.kind === "project") ?? null;
		const group = nodes.find((n) => n.id === `g_${key}`) ?? null;
		const months = nodes
			.filter((n) => n.kind === "group" && isMonth(n.id))
			.sort((a, b) => b.id.localeCompare(a.id));
		const kinds = FILTERED.map(({ kind, title }) => ({
			kind,
			title,
			items: nodes.filter((n) => n.kind === kind).sort(newest),
		})).filter((k) => k.items.length > 0);
		const named = projectNode ?? group;
		return {
			key,
			name: named
				? nameOf(named)
				: key === "shared"
					? "Topics across projects"
					: "No project",
			total: nodes.reduce(
				(sum, n) =>
					sum +
					(n.kind === "group" ? (n.count ?? 0) : n.kind === "project" ? 0 : 1),
				0,
			),
			group,
			projectNode,
			kinds,
			months,
		};
	});
}

/** The most bubbles the server takes as open. */
const OPEN_MAX = 50;

/** The open bubbles with one opened or closed; closing a project closes its months. */
export function toggleOpen(
	open: readonly string[],
	id: string,
	on: boolean,
): string[] {
	if (on) return open.includes(id) ? [...open] : [...open, id].slice(-OPEN_MAX);
	const months = id.startsWith("g_") ? `m_${id.slice(2)}_` : null;
	return open.filter((o) => o !== id && !(months && o.startsWith(months)));
}

/** Something a search found. */
export interface Found {
	id: string;
	project: string | null;
	date: number;
}

const monthOf = (at: number) =>
	new Date(at).toISOString().slice(0, 7).replace("-", "");

/** The bubble that holds an item that is not a dot of this map, or null. */
function bubbleOf(index: MapIndex, item: Found): string | null {
	const key = item.project ?? "none";
	if (index.byId.has(`g_${key}`)) return `g_${key}`;
	const month = `m_${key}_${monthOf(item.date)}`;
	return index.byId.has(month) ? month : null;
}

/** The bubbles to open so that an item becomes a dot: the next step only. */
export function openFor(index: MapIndex, item: Found): string[] {
	if (index.byId.has(item.id)) return [];
	const bubble = bubbleOf(index, item);
	return bubble ? [bubble] : [];
}

/** Where the results of a search stand on the map: as dots, or inside bubbles. */
export function foundIn(index: MapIndex, results: readonly Found[]) {
	const ids = new Set<string>();
	const inside = new Map<string, number>();
	for (const item of results) {
		if (index.byId.has(item.id)) ids.add(item.id);
		else {
			const bubble = bubbleOf(index, item);
			if (bubble) inside.set(bubble, (inside.get(bubble) ?? 0) + 1);
		}
	}
	return { ids, inside };
}
