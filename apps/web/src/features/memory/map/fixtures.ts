import {
	type MapKind,
	type MapNode,
	MEMORY_MAP_DOTS,
	type MemoryFactLevel,
	type MemoryMap,
	type MemoryMapFilter,
	type NewDot,
	type PlacedDot,
	placeNew,
} from "@neo/shared";
import { useMemo } from "react";
import type { UseMemoryMap } from "./source";

// Made-up maps for tests and for looking at the screen. It answers a filter the way the server does (bubbles above 700
// dots, months in a large project, places that stay), so that the screen can be tried whole. No app code imports it.

export interface FixtureDot {
	id: string;
	kind: Exclude<MapKind, "group">;
	label: string;
	project: string | null;
	date: number;
	level?: MemoryFactLevel;
	old?: boolean;
	replaced?: boolean;
	wrong?: boolean;
	doubt?: boolean;
	note?: string;
	/** What it has a line to, beside its project. */
	links: string[];
}

export const FIXTURE_NOW = Date.UTC(2026, 11, 20, 12);
const DAY = 24 * 3600_000;

const NAMES = [
	"garden-planner",
	"invoice-tool",
	"recipe-site",
	"bike-log",
	"photo-sorter",
	"tide-table",
	"seed-catalog",
	"chess-clock",
];
const PAGES = ["Backups", "Time zones", "Release steps", "Printer setup"];
const SENTENCES = [
	"The build uses pnpm.",
	"Times are stored in UTC.",
	"The test server listens on port 3000.",
	"Exports are written as CSV.",
	"Errors are shown in plain words.",
];
const TALKS = [
	"The reload fails after adding a route",
	"Sorting the list by date",
	"A form loses what was typed",
	"Rounding of amounts",
];
const LEVELS: MemoryFactLevel[] = ["owner", "said", "seen", "guess"];

export interface FixtureShape {
	projects?: number;
	/** Per project. */
	facts?: number;
	conversations?: number;
	pages?: number;
}

/** The same shape gives the same dots. */
export function fixtureDots({
	projects = 3,
	facts = 12,
	conversations = 6,
	pages = 2,
}: FixtureShape = {}): FixtureDot[] {
	const dots: FixtureDot[] = [];
	const at = (n: number) => FIXTURE_NOW - ((n * 7) % 360) * DAY;
	for (let p = 0; p < projects; p++) {
		const project = `p${p}`;
		const name = NAMES[p % NAMES.length] as string;
		dots.push({
			id: project,
			kind: "project",
			label: p < NAMES.length ? name : `${name}-${p}`,
			project,
			date: FIXTURE_NOW - 400 * DAY,
			links: [],
		});
		for (let c = 0; c < conversations; c++)
			dots.push({
				id: `c${p}_${c}`,
				kind: "conversation",
				label: `${TALKS[c % TALKS.length]} (${c + 1})`,
				project,
				date: at(c),
				links: [],
			});
		for (let f = 0; f < facts; f++) {
			const replaced = f % 9 === 8;
			dots.push({
				id: `f${p}_${f}`,
				kind: "fact",
				label: `${SENTENCES[f % SENTENCES.length]} (${name} ${f + 1})`,
				project,
				date: at(f + 1),
				level: LEVELS[f % LEVELS.length],
				...(replaced ? { replaced: true } : {}),
				...(replaced && f % 2 === 0 ? { wrong: true } : {}),
				...(f % 11 === 5 ? { old: true } : {}),
				...(f % 13 === 6 ? { doubt: true } : {}),
				links: conversations ? [`c${p}_${f % conversations}`] : [],
			});
		}
		for (let g = 0; g < pages; g++)
			dots.push({
				id: `g${p}x${g}`,
				kind: "page",
				label: PAGES[(p + g) % PAGES.length] as string,
				project,
				date: at(g),
				note: `note${String(p).padStart(4, "0")}${String(g).padStart(4, "0")}`,
				links: Array.from(
					{ length: Math.min(3, facts) },
					(_, i) => `f${p}_${(g * 3 + i) % Math.max(1, facts)}`,
				),
			});
	}
	return dots;
}

const ORDER: MapKind[] = [
	"project",
	"group",
	"topic",
	"conversation",
	"fact",
	"page",
];
const MONTHS_FROM = 200;
const FACTS_MONTHS_FROM = 1000;
const monthOf = (at: number) =>
	new Date(at).toISOString().slice(0, 7).replace("-", "");

interface Shown {
	id: string;
	project: string | null;
	dot?: FixtureDot;
	bubble?: { label: string; members: FixtureDot[] };
}

function arrange(dots: FixtureDot[], open: ReadonlySet<string>): Shown[] {
	const single = (dot: FixtureDot): Shown => ({
		id: dot.id,
		project: dot.project,
		dot,
	});
	if (dots.length <= MEMORY_MAP_DOTS) return dots.map(single);
	const groups = new Map<string, FixtureDot[]>();
	for (const dot of dots) if (dot.kind === "project") groups.set(dot.id, []);
	for (const dot of dots) {
		if (dot.kind === "project") continue;
		const key = dot.project ?? "none";
		const have = groups.get(key);
		if (have) have.push(dot);
		else groups.set(key, [dot]);
	}
	const shown: Shown[] = [];
	for (const [key, members] of groups) {
		const project = dots.find((d) => d.id === key);
		const id = `g_${key}`;
		if (!open.has(id)) {
			shown.push({
				id,
				project: project?.id ?? null,
				bubble: { label: project?.label ?? "", members },
			});
			continue;
		}
		if (project) shown.push(single(project));
		const monthly = new Set<MapKind>();
		if (members.filter((m) => m.kind === "conversation").length > MONTHS_FROM)
			monthly.add("conversation");
		if (members.filter((m) => m.kind === "fact").length > FACTS_MONTHS_FROM)
			monthly.add("fact");
		const months = new Map<string, FixtureDot[]>();
		for (const member of members) {
			if (!monthly.has(member.kind)) {
				shown.push(single(member));
				continue;
			}
			const month = `m_${key}_${monthOf(member.date)}`;
			const have = months.get(month);
			if (have) have.push(member);
			else months.set(month, [member]);
		}
		for (const [month, its] of [...months].sort(([a], [b]) =>
			a.localeCompare(b),
		))
			if (open.has(month)) shown.push(...its.map(single));
			else
				shown.push({
					id: month,
					project: project?.id ?? null,
					bubble: {
						label: month.slice(-6).replace(/^(\d{4})/, "$1-"),
						members: its,
					},
				});
	}
	return shown;
}

/** A server of these dots: it keeps the places it has given, as the real one does. */
export function fixtureServer(dots: readonly FixtureDot[]) {
	const all = [...dots];
	const byId = new Map(all.map((d) => [d.id, d]));
	const places = new Map<string, PlacedDot>();
	const links: [string, string][] = [];
	for (const dot of all) {
		if (dot.kind !== "project" && dot.project && byId.has(dot.project))
			links.push([dot.id, dot.project]);
		for (const to of dot.links) if (byId.has(to)) links.push([dot.id, to]);
	}
	const sizes = new Map<string, number>();
	for (const dot of all)
		if (dot.project && dot.kind !== "project")
			sizes.set(dot.project, (sizes.get(dot.project) ?? 0) + 1);

	return (filter: MemoryMapFilter): MemoryMap => {
		const shown = arrange(all, new Set(filter.open));
		const placeId = (thing: Shown) =>
			thing.id.startsWith("g_") && thing.project ? thing.project : thing.id;
		const added: NewDot[] = shown
			.filter((thing) => !places.has(placeId(thing)))
			.map((thing): NewDot => {
				const id = placeId(thing);
				const kind = byId.get(id)?.kind ?? "group";
				return {
					id,
					kind,
					project: thing.project,
					near: thing.dot?.links ?? [],
					...(kind === "project" ? { size: sizes.get(id) ?? 0 } : {}),
				};
			})
			// in the server's order: months end up near their project's dot
			.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
		const found = placeNew(places, added);
		for (const dot of added)
			places.set(dot.id, {
				...(found.get(dot.id) as { x: number; y: number }),
				project: dot.project,
			});

		const kinds = new Set(filter.kinds);
		const visible = (dot: FixtureDot) =>
			(!filter.project || dot.project === filter.project) &&
			(dot.kind === "project" ||
				(kinds.has(dot.kind) &&
					(filter.since === undefined || dot.date >= filter.since) &&
					(filter.old || !dot.replaced)));

		const nodes: MapNode[] = [];
		const drawn = new Map<string, string>();
		for (const thing of shown) {
			const { x, y } = places.get(placeId(thing)) as PlacedDot;
			if (thing.dot) {
				if (!visible(thing.dot)) continue;
				const { links: _, ...node } = thing.dot;
				nodes.push({ ...node, x, y });
				drawn.set(thing.id, thing.id);
				continue;
			}
			const bubble = thing.bubble as NonNullable<Shown["bubble"]>;
			if (filter.project && thing.project !== filter.project) continue;
			const members = bubble.members.filter(visible);
			if (members.length === 0 && thing.id.startsWith("m_")) continue;
			nodes.push({
				id: thing.id,
				kind: "group",
				label: bubble.label,
				project: thing.project,
				x,
				y,
				count: members.length,
			});
			for (const member of members) drawn.set(member.id, thing.id);
			if (thing.id.startsWith("g_") && thing.project)
				drawn.set(thing.project, thing.id);
		}
		const counted = new Map<string, [string, string, number]>();
		for (const [a, b] of links) {
			const from = drawn.get(a);
			const to = drawn.get(b);
			if (!from || !to || from === to) continue;
			const have = counted.get(`${from} ${to}`);
			if (have) have[2]++;
			else counted.set(`${from} ${to}`, [from, to, 1]);
		}
		return {
			nodes,
			lines: [...counted.values()],
			grouped: all.length > MEMORY_MAP_DOTS,
			total: all.length,
		};
	};
}

/** The hook of a map of these dots; it answers at once. */
export function fixtureSource(dots: readonly FixtureDot[]): UseMemoryMap {
	const server = fixtureServer(dots);
	return (filter) => {
		const key = JSON.stringify(filter);
		const map = useMemo(() => server(JSON.parse(key)), [key]);
		return { map, error: null };
	};
}
