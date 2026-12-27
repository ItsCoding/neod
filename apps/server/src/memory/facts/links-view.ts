import { NeoError, topicKey, topicName } from "@neo/shared";
import type { Db } from "../../db/open.js";
import { memoryProject } from "../../db/schema.js";
import type { FactsApp } from "./app.js";
import type { Facts } from "./store.js";
import type { TopicEntry, Topics } from "./topics.js";

// What the screens about topics ask: the list, one topic, the map of projects and topics, and what one project has. The
// owner sees everything; what keeps projects apart is in the store, which never puts two on one topic.

/** Facts of each topic a map draws. */
const DRAWN_PER_TOPIC = 9;
/** A memory of at most this many facts is drawn with its facts. */
const SMALL = 150;
/** Facts one topic's screen lists. */
const LISTED = 200;

export interface LinksViewDeps {
	db: Db;
	facts: Facts;
	topics: Topics;
	rows: Pick<FactsApp, "row">;
}

/** Two names that may mean one: one begins with the other, or they differ in one letter. */
function alike(a: string, b: string): boolean {
	const [short, long] = a.length <= b.length ? [a, b] : [b, a];
	if (short.length < 4 || long.length - short.length > 3) return false;
	if (long.startsWith(short)) return true;
	if (short.length < 5 || long.length - short.length > 1) return false;
	let at = 0;
	while (at < short.length && short[at] === long[at]) at += 1;
	const rest = long.length === short.length ? at + 1 : at;
	return long.slice(at + 1) === short.slice(rest);
}

export function createLinksView(deps: LinksViewDeps) {
	const { db, facts, topics } = deps;

	const projects = () =>
		new Map(
			db
				.select({
					id: memoryProject.id,
					name: memoryProject.name,
					apart: memoryProject.apart,
				})
				.from(memoryProject)
				.all()
				.map((p) => [p.id, p]),
		);

	const summary = (entry: TopicEntry, names: ReturnType<typeof projects>) => ({
		id: entry.id,
		name: entry.name,
		hidden: entry.hidden,
		facts: entry.projects.reduce((sum, p) => sum + p.facts, 0),
		projects: entry.projects
			.map((p) => ({
				project: p.project,
				name: p.project === null ? null : (names.get(p.project)?.name ?? null),
				facts: p.facts,
			}))
			.sort((a, b) => b.facts - a.facts),
	});

	const entry = (id: string) => {
		const found = topics.list().find((t) => t.id === id);
		if (!found) throw new NeoError("NOT_FOUND", "No such topic");
		return found;
	};

	/** The newest facts of these ids that have not faded, one of each group. */
	const shown = (
		ids: string[],
		limit: number,
		projects: string[] | null = null,
	) =>
		ids.length === 0
			? []
			: facts.recent(
					{
						projects,
						everywhere: projects === null,
						state: "current",
						ids,
						leading: true,
						faded: false,
					},
					limit,
				);

	return {
		list() {
			const names = projects();
			const all = topics
				.list()
				.map((t) => summary(t, names))
				.sort(
					(a, b) =>
						b.projects.length - a.projects.length ||
						b.facts - a.facts ||
						a.name.localeCompare(b.name),
				);
			const open = all.filter((t) => !t.hidden);
			const pairs: { from: string; into: string }[] = [];
			const keys = open.map((t) => topicKey(t.name));
			for (let i = 0; i < open.length && pairs.length < 5; i++)
				for (let j = i + 1; j < open.length; j++) {
					const [a, b] = [open[i], open[j]];
					if (!a || !b || !alike(keys[i] ?? "", keys[j] ?? "")) continue;
					// the smaller goes into the larger
					pairs.push(
						a.facts >= b.facts
							? { from: b.id, into: a.id }
							: { from: a.id, into: b.id },
					);
					break;
				}
			return { topics: all, alike: pairs };
		},

		get(id: string) {
			const found = entry(id);
			const ids = topics.factsOf(id);
			const list = shown(ids, LISTED);
			return {
				topic: summary(found, projects()),
				joined: found.joined,
				facts: list.map((fact) => deps.rows.row(fact)),
				faded:
					ids.length === 0
						? 0
						: facts.total({
								projects: null,
								everywhere: true,
								state: "current",
								ids,
								leading: true,
								faded: true,
							}),
			};
		},

		/** `project`: that one alone, with the newest facts of each of its topics. */
		map(project?: string) {
			const names = projects();
			const counts = facts.perProject({
				projects: null,
				everywhere: false,
				state: "current",
				leading: true,
				faded: false,
			});
			const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
			const all = topics
				.list()
				.filter((t) => !t.hidden)
				.map((t) => ({
					id: t.id,
					name: t.name,
					projects: t.projects.flatMap((p) =>
						p.project === null ? [] : [{ project: p.project, facts: p.facts }],
					),
				}))
				.filter(
					(t) =>
						t.projects.length > 0 &&
						(project === undefined ||
							t.projects.some((p) => p.project === project)),
				);
			const drawn =
				project !== undefined || total <= SMALL
					? all.flatMap((t) => {
							// picked with the project, so that newer facts of others do not take its places
							const list = shown(
								topics.factsOf(t.id),
								DRAWN_PER_TOPIC,
								project === undefined ? null : [project],
							);
							return list.map((f) => ({
								id: f.id,
								topic: t.id,
								project: f.project,
								text: f.text,
							}));
						})
					: [];
			return {
				projects: [...names.values()]
					.filter((p) => (counts.get(p.id) ?? 0) > 0)
					.map((p) => ({
						id: p.id,
						name: p.name,
						apart: p.apart,
						facts: counts.get(p.id) ?? 0,
					})),
				topics: all,
				facts: drawn,
				total,
			};
		},

		/** What one project has, for its screen. */
		ofProject(project: string) {
			const found = projects().get(project);
			if (!found) throw new NeoError("NOT_FOUND", "No such project");
			return {
				apart: found.apart,
				topics: topics
					.list()
					.filter(
						(t) => !t.hidden && t.projects.some((p) => p.project === project),
					)
					.map((t) => ({
						id: t.id,
						name: t.name,
						others: t.projects.filter((p) => p.project !== project).length,
					})),
			};
		},

		/** A fact's topics, with how many facts of other projects are on each. */
		ofFact(id: string) {
			const counts = new Map(
				topics.about(id, null).map((t) => [t.name, t.others]),
			);
			return (topics.of([id], null).get(id) ?? []).map((t) => ({
				...t,
				others: counts.get(t.name) ?? 0,
			}));
		},

		/** The owner puts a fact on a topic. */
		add(fact: string, name: string) {
			if (topicName(name) === null)
				throw new NeoError(
					"INVALID",
					"A topic is one to three words of plain text, at most 32 characters.",
				);
			topics.assign(fact, [name], "owner");
		},
	};
}

export type LinksView = ReturnType<typeof createLinksView>;
