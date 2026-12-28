import {
	type MapNode,
	MEMORY_MAP_DOTS,
	type MemoryMap,
	type MemoryMapFilter,
	type NewDot,
	type PlacedDot,
	placeNew,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	memoryFact,
	memoryMapPlace,
	memoryProject,
	memorySession,
} from "../../db/schema.js";
import type { FactFilter, Facts } from "../facts/store.js";
import type { Topics } from "../facts/topics.js";
import type { Pages } from "./store.js";

// The map: what there is as dots and the lines the data give, nothing made up. A dot's place is kept, so that the map looks
// the same from day to day and under every filter; only what is new is placed. A large memory comes as one bubble a project,
// an opened one with many conversations as one bubble a month. Labels are read when asked for, and stored nowhere.

const LABEL_MAX = 80;
/** More conversations of one opened project come as months; so do more facts than the second. */
const MONTHS_FROM = 200;
const FACTS_MONTHS_FROM = 1000;
const OLD_MS = 180 * 24 * 3600_000;
/** The group of what has no project. */
const NONE = "none";

export interface MapDeps {
	db: Db;
	facts: Pick<Facts, "list">;
	topics: Pick<Topics, "list" | "links">;
	pages: Pick<Pages, "rows" | "paragraphs">;
	/** The note of a page; null: it is in the trash or deleted, and not shown. */
	note(noteId: string): { title: string } | null;
	clock(): number;
}

type Item = Omit<MapNode, "x" | "y" | "count"> & {
	date: number;
	/** What it stands by when it is new. */
	near: string[];
};

/** A thing with a place: a dot, or a bubble with the items it stands for. */
interface Shown {
	id: string;
	project: string | null;
	item?: Item;
	bubble?: { label: string; members: Item[] };
}

const cut = (text: string) => {
	const characters = [...text];
	return characters.length > LABEL_MAX
		? `${characters.slice(0, LABEL_MAX).join("")}…`
		: text;
};
const monthOf = (at: number) =>
	new Date(at).toISOString().slice(0, 7).replace("-", "");

export function createMemoryMap(deps: MapDeps) {
	const { db, facts, pages, topics } = deps;

	/** The facts of one project; null: of none. */
	function* factsOf(
		project: string | null,
		only: Pick<FactFilter, "faded" | "leading"> = {},
	) {
		let cursor: string | undefined;
		do {
			const page = facts.list({
				projects: project === null ? [] : [project],
				everywhere: project === null,
				...only,
				cursor,
				limit: 200,
			});
			yield* page.facts;
			cursor = page.cursor;
		} while (cursor);
	}

	/** The texts of the facts of one project (null: of none), for the dots that stand on the map. */
	function labels(project: string | null, items: Map<string, Item>) {
		for (const fact of factsOf(project)) {
			const item = items.get(fact.id);
			if (item) item.label = cut(fact.text);
		}
	}

	/** Projects and topics, and of the project asked for the facts on its topics: one of each group, none that faded. */
	function topicsAlone(
		items: Map<string, Item>,
		sorted: Set<string>,
		project: string | undefined,
	) {
		const drawn = new Set<string>();
		if (project !== undefined)
			for (const { id } of factsOf(project, { faded: false, leading: true }))
				if (sorted.has(id)) drawn.add(id);
		return new Map(
			[...items].filter(
				([id, item]) =>
					item.kind === "project" || item.kind === "topic" || drawn.has(id),
			),
		);
	}

	/** Everything there is, and the lines between it. */
	function gather() {
		const items = new Map<string, Item>();
		const links: [string, string][] = [];
		/** A topic, a project it is of, and how many of the project's facts are on it. */
		const homes: [string, string, number][] = [];
		/** The facts that are on a topic of the map. */
		const sorted = new Set<string>();
		const add = (item: Item) => void items.set(item.id, item);
		const line = (from: string, to: string) => {
			if (items.has(from) && items.has(to)) links.push([from, to]);
		};
		const now = deps.clock();

		// without their texts: a fact behind a bubble is not opened
		const all = db
			.select({
				id: memoryFact.id,
				project: memoryFact.projectId,
				kind: memoryFact.kind,
				level: memoryFact.level,
				state: memoryFact.state,
				pinned: memoryFact.pinned,
				contradicts: memoryFact.contradicts,
				at: memoryFact.happenedAt,
				session: memoryFact.sessionId,
			})
			.from(memoryFact)
			.orderBy(memoryFact.happenedAt, memoryFact.id)
			.all();
		const sessions = db
			.select({
				id: memorySession.id,
				project: memorySession.projectId,
				title: memorySession.title,
				at: memorySession.lastAt,
			})
			.from(memorySession)
			.all();
		const used = new Set<string | null>([
			...all.map((f) => f.project),
			...sessions.map((s) => s.project),
		]);
		for (const p of db
			.select()
			.from(memoryProject)
			.orderBy(memoryProject.createdAt, memoryProject.id)
			.all())
			if (!p.blocked || used.has(p.id))
				add({
					id: p.id,
					kind: "project",
					label: p.name,
					project: p.id,
					date: p.createdAt,
					near: [],
				});
		for (const s of sessions)
			add({
				id: s.id,
				kind: "conversation",
				label: cut(s.title),
				project: s.project,
				date: s.at,
				near: [],
			});
		for (const fact of all) {
			const current = fact.state === "current";
			const talk =
				fact.session && items.has(fact.session) ? fact.session : undefined;
			add({
				id: fact.id,
				kind: "fact",
				label: "",
				project: fact.project,
				date: fact.at,
				level: fact.level,
				...(current ? {} : { replaced: true }),
				...(fact.state === "wrong" ? { wrong: true } : {}),
				...(current &&
				!fact.pinned &&
				(fact.kind === "decision" || fact.kind === "preference") &&
				fact.at < now - OLD_MS
					? { old: true }
					: {}),
				...(current && fact.contradicts ? { doubt: true } : {}),
				near: talk ? [talk] : [],
			});
		}

		// a set: a fact may be on two names that were joined into one
		const onTopic = new Map<string, Set<Item>>();
		for (const { topic, fact } of topics.links()) {
			const item = items.get(fact);
			if (!item) continue;
			const have = onTopic.get(topic);
			if (have) have.add(item);
			else onTopic.set(topic, new Set([item]));
		}
		for (const topic of topics.list()) {
			const its = onTopic.get(topic.id);
			if (topic.hidden || !its) continue;
			const of = new Map<string | null, number>();
			for (const { project } of its)
				of.set(project, (of.get(project) ?? 0) + 1);
			const [first = null] = of.keys();
			const shared = [...of].flatMap(([p, n]) =>
				p === null ? [] : [[topic.id, p, n] as [string, string, number]],
			);
			add({
				id: topic.id,
				kind: "topic",
				label: cut(topic.name),
				project: of.size === 1 ? first : null,
				date: [...its].reduce((last, f) => Math.max(last, f.date), 0),
				near: of.size === 1 ? [] : shared.map(([, p]) => p),
			});
			homes.push(...shared);
			for (const fact of its) {
				sorted.add(fact.id);
				line(topic.id, fact.id);
			}
		}

		const paragraphs = pages.paragraphs({});
		for (const page of pages.rows()) {
			const note = deps.note(page.noteId);
			if (!note) continue;
			const its = paragraphs.filter((p) => p.page === page.id);
			add({
				id: page.id,
				kind: "page",
				label: cut(note.title),
				project: page.project,
				note: page.noteId,
				date: Math.max(0, ...its.map((p) => p.changedAt)),
				near: [...new Set(its.flatMap((p) => p.facts))],
			});
		}

		for (const item of items.values()) {
			// a topic's lines to its projects are its homes
			if (item.kind !== "project" && item.kind !== "topic" && item.project)
				line(item.id, item.project);
			if (item.kind === "fact" && item.near[0]) line(item.id, item.near[0]);
			if (item.kind === "page") for (const f of item.near) line(item.id, f);
		}
		// one line between two pages, however they are linked; it counts the ways
		for (const paragraph of paragraphs)
			for (const to of new Set(paragraph.links)) {
				const [a, b] = [paragraph.page, to].sort() as [string, string];
				if (a !== b) line(a, b);
			}
		return { items, links, homes, sorted };
	}

	/** What stands on the map with these bubbles open, before any filter. */
	function arrange(items: Map<string, Item>, open: Set<string>): Shown[] {
		const dot = (item: Item): Shown => ({
			id: item.id,
			project: item.project,
			item,
		});
		if (items.size <= MEMORY_MAP_DOTS) return [...items.values()].map(dot);

		const groups = new Map<string, Item[]>();
		for (const item of items.values()) {
			// a topic page, and a topic of several projects, is of no project and stays a dot
			if (item.kind === "project") groups.set(item.id, []);
		}
		const shown: Shown[] = [];
		const loose: Shown[] = [];
		for (const item of items.values()) {
			if (item.kind === "project") continue;
			if ((item.kind === "page" || item.kind === "topic") && !item.project) {
				loose.push(dot(item));
				continue;
			}
			const key = item.project ?? NONE;
			groups.set(key, [...(groups.get(key) ?? []), item]);
		}
		for (const [key, members] of groups) {
			const project = items.get(key);
			const id = `g_${key}`;
			if (!open.has(id)) {
				shown.push({
					id,
					project: project?.id ?? null,
					bubble: { label: project?.label ?? "", members },
				});
				continue;
			}
			if (project) shown.push(dot(project));
			const of = (kind: Item["kind"]) => members.filter((m) => m.kind === kind);
			const monthly = new Set<Item["kind"]>();
			if (of("conversation").length > MONTHS_FROM) monthly.add("conversation");
			if (of("fact").length > FACTS_MONTHS_FROM) monthly.add("fact");
			const months = new Map<string, Item[]>();
			for (const member of members) {
				const month = `m_${key}_${monthOf(member.date)}`;
				if (!monthly.has(member.kind)) shown.push(dot(member));
				else months.set(month, [...(months.get(month) ?? []), member]);
			}
			for (const [month, its] of [...months].sort(([a], [b]) =>
				a.localeCompare(b),
			))
				if (open.has(month)) shown.push(...its.map(dot));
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
		return [...shown, ...loose];
	}

	/** The place of everything that stands on the map; what is new gets one, and that of what is gone is dropped. */
	function places(
		items: Map<string, Item>,
		shown: Shown[],
	): Map<string, PlacedDot> {
		/** A closed project's bubble stands where its dot does. */
		const placeId = (thing: Shown) =>
			thing.id.startsWith("g_") && thing.project ? thing.project : thing.id;
		const bubbles = new Set([`g_${NONE}`]);
		for (const item of items.values())
			if (item.kind === "conversation" || item.kind === "fact")
				bubbles.add(`m_${item.project ?? NONE}_${monthOf(item.date)}`);

		return db.transaction(() => {
			const known = new Map<string, PlacedDot>();
			const gone: { kind: PlacedKind; ref: string }[] = [];
			const trashed = new Set(pages.rows().map((p) => p.id));
			for (const row of db.select().from(memoryMapPlace).all()) {
				if (
					items.has(row.ref) ||
					bubbles.has(row.ref) ||
					// a page in the trash keeps its place
					trashed.has(row.ref)
				)
					known.set(row.ref, { x: row.x, y: row.y, project: row.projectId });
				else gone.push(row);
			}
			for (const { kind, ref } of gone)
				db.delete(memoryMapPlace)
					.where(
						and(eq(memoryMapPlace.kind, kind), eq(memoryMapPlace.ref, ref)),
					)
					.run();

			const sizes = new Map<string, number>();
			for (const item of items.values())
				if (item.project && item.kind !== "project")
					sizes.set(item.project, (sizes.get(item.project) ?? 0) + 1);
			const order = [
				"project",
				"group",
				"topic",
				"conversation",
				"fact",
				"page",
			];
			const added: NewDot[] = shown
				.filter((thing) => !known.has(placeId(thing)))
				.map((thing): NewDot => {
					const id = placeId(thing);
					const kind = items.get(id)?.kind ?? "group";
					const near = thing.item?.near ?? [];
					return {
						id,
						kind,
						project: thing.project,
						// a topic page also stands towards the projects of its facts: those may be behind bubbles
						near:
							kind === "page" && !thing.project
								? [...near, ...near.flatMap((f) => items.get(f)?.project ?? [])]
								: near,
						...(kind === "project" ? { size: sizes.get(id) ?? 0 } : {}),
					};
				})
				.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
			const found = placeNew(known, added);
			for (const dot of added) {
				const at = found.get(dot.id) as { x: number; y: number };
				known.set(dot.id, { ...at, project: dot.project });
				db.insert(memoryMapPlace)
					.values({
						kind: dot.kind,
						ref: dot.id,
						projectId: dot.project,
						...at,
					})
					.run();
			}
			return new Map(
				shown.map((t) => [t.id, known.get(placeId(t)) as PlacedDot]),
			);
		});
	}
	type PlacedKind = (typeof memoryMapPlace.$inferSelect)["kind"];

	return {
		memoryMap(filter: MemoryMapFilter): MemoryMap {
			const { items, links, homes, sorted } = gather();
			// the map of topics is small enough to be drawn whole where the map of everything is not
			const base = filter.topics
				? topicsAlone(items, sorted, filter.project)
				: items;
			const shown = arrange(base, new Set(filter.open));
			const at = places(items, shown);
			for (const project of new Set(
				shown.flatMap((t) => (t.item?.kind === "fact" ? [t.item.project] : [])),
			))
				labels(project, items);

			const kinds = new Set(filter.topics ? ["topic", "fact"] : filter.kinds);
			const passes = (item: Item) =>
				item.kind === "project" ||
				(kinds.has(item.kind) &&
					(filter.since === undefined || item.date >= filter.since) &&
					(filter.old || !item.replaced));
			/** Of one project: its own, and the topics and topic pages linked to what of it is shown. */
			const linked = new Set<string>();
			if (filter.project)
				for (const [a, b] of [...links, ...homes])
					for (const [one, other] of [
						[a, b],
						[b, a],
					] as const) {
						const item = items.get(other) as Item;
						if (item.project === filter.project && passes(item))
							linked.add(one);
					}
			const visible = (item: Item) =>
				passes(item) &&
				(!filter.project ||
					item.project === filter.project ||
					(item.project === null &&
						(item.kind === "page" || item.kind === "topic") &&
						linked.has(item.id)));

			const nodes: MapNode[] = [];
			/** The node each item is drawn as. */
			const drawn = new Map<string, string>();
			for (const thing of shown) {
				const { x, y } = at.get(thing.id) as PlacedDot;
				if (thing.item) {
					if (!visible(thing.item)) continue;
					const { date, near: _, ...node } = thing.item;
					nodes.push({ ...node, ...(date > 0 ? { date } : {}), x, y });
					drawn.set(thing.id, thing.id);
				} else if (thing.bubble) {
					if (filter.project && thing.project !== filter.project) continue;
					const members = thing.bubble.members.filter(visible);
					// a project stays on the map when the filter leaves it empty; a month does not
					if (members.length === 0 && thing.id.startsWith("m_")) continue;
					nodes.push({
						id: thing.id,
						kind: "group",
						label: thing.bubble.label,
						project: thing.project,
						x,
						y,
						count: members.length,
					});
					for (const member of members) drawn.set(member.id, thing.id);
					if (thing.id.startsWith("g_") && thing.project)
						drawn.set(thing.project, thing.id);
				}
			}

			const counted = new Map<string, [string, string, number]>();
			for (const [a, b] of links) {
				const [from, to] = [drawn.get(a), drawn.get(b)];
				if (!from || !to || from === to) continue;
				const have = counted.get(`${from} ${to}`);
				if (have) have[2]++;
				else counted.set(`${from} ${to}`, [from, to, 1]);
			}
			// a topic is linked to its projects also where their facts are not drawn
			for (const [topic, project, facts] of homes) {
				const [from, to] = [drawn.get(topic), drawn.get(project)];
				if (from && to && from !== to && !counted.has(`${from} ${to}`))
					counted.set(`${from} ${to}`, [from, to, facts]);
			}
			return {
				nodes,
				lines: [...counted.values()],
				grouped: base.size > MEMORY_MAP_DOTS,
				total: base.size,
			};
		},
	};
}
