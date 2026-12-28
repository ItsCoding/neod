import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { MEMORY_FACT_TOPICS, NeoError, topicKey, topicName } from "@neo/shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	memoryAnswer,
	memoryFact,
	memoryFactTopic,
	memoryProject,
	memoryTopic,
} from "../../db/schema.js";

// Topics that facts are about, across projects. A name is sealed, and it came out of collected text: nothing here puts
// one into a log or an error. A computer is told a name only if it may see the project whose facts first gave it, or the
// owner wrote it. A project kept to itself has topics of its own, which no other project's facts are ever on.

/** The projects a computer may see; null: the owner, who sees all. */
export type TopicSight = readonly string[] | null;

export interface Topic {
	id: string;
	name: string;
}

export interface TopicEntry extends Topic {
	hidden: boolean;
	/** The names that were joined into this one. */
	joined: Topic[];
	/** Current facts on it, by project; null: facts of no project. */
	projects: { project: string | null; facts: number }[];
}

export interface Topics {
	/** Puts a fact on topics. A name that is none, or that the fact may not get, is left out. */
	assign(
		factId: string,
		names: readonly string[],
		by: "neod" | "owner",
		sortRun?: string,
	): void;
	/** The topics of each fact that has one the viewer may be told. */
	of(factIds: readonly string[], sight: TopicSight): Map<string, Topic[]>;
	/** A fact's topics, and how many current facts of other projects the viewer may see are on each. */
	about(factId: string, sight: TopicSight): { name: string; others: number }[];
	/** The names a model call about facts of this project may be given: what its computer may be told. */
	names(project: string | null, sight: TopicSight, limit?: number): string[];
	/** Every topic in use, for the owner. */
	list(): TopicEntry[];
	/** Every current fact on a topic, with the topic as it is after every joining. */
	links(): { fact: string; topic: string }[];
	/** The current facts on a topic, with those of the names joined into it. */
	factsOf(id: string): string[];
	/** The owner takes a fact off a topic: it is never put there again by neod. */
	remove(factId: string, topicId: string): void;
	rename(id: string, name: string): void;
	merge(id: string, into: string): void;
	unmerge(id: string): void;
	hide(id: string, on: boolean): void;
	/** After a project was kept to itself, or let go again: moves its facts to the topics they belong on. */
	setApart(projectId: string): void;
	/** Takes the topics that are left with no fact. */
	sweep(): void;
	/** Takes a sorting-in run's topics off the facts again; those the owner put or took off stay. */
	unsort(run: string): void;
}

export interface TopicsDeps {
	db: Db;
	key: { get(): Buffer | null; ensure(): Buffer };
	clock: () => number;
	newId?: () => string;
}

type Row = typeof memoryTopic.$inferSelect;
type Link = typeof memoryFactTopic.$inferSelect;

const NONCE = 12;
const TAG = 16;
const NAMES_MAX = 60;

function seal(key: Buffer, id: string, name: string): Buffer {
	const nonce = randomBytes(NONCE);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(id));
	return Buffer.concat([
		nonce,
		cipher.update(name, "utf8"),
		cipher.final(),
		cipher.getAuthTag(),
	]);
}

function open(key: Buffer, id: string, sealed: Buffer): string {
	const decipher = createDecipheriv(
		"aes-256-gcm",
		key,
		sealed.subarray(0, NONCE),
	);
	decipher.setAAD(Buffer.from(id));
	decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
	return Buffer.concat([
		decipher.update(sealed.subarray(NONCE, sealed.length - TAG)),
		decipher.final(),
	]).toString("utf8");
}

/** The last part of a repository's address, as a project is often named by. */
const repositoryName = (key: string) =>
	key
		.replace(/\/+$/, "")
		.split(/[/:]/)
		.at(-1)
		?.replace(/\.git$/, "") ?? "";

export function createTopics(deps: TopicsDeps): Topics {
	const { db, key, clock } = deps;
	const newId = deps.newId ?? randomUUID;

	const hashOf = (name: string) =>
		createHmac("sha256", key.ensure()).update(topicKey(name)).digest("hex");

	const rows = () =>
		new Map(
			db
				.select()
				.from(memoryTopic)
				.all()
				.map((row) => [row.id, row]),
		);

	/** The topic a row stands for, after every joining. */
	function final(all: Map<string, Row>, row: Row): Row {
		const seen = new Set<string>();
		let at = row;
		while (at.mergedInto && !seen.has(at.id)) {
			seen.add(at.id);
			const next = all.get(at.mergedInto);
			if (!next) break;
			at = next;
		}
		return at;
	}

	function nameOf(row: Row): string | null {
		const have = key.get();
		if (!have) return null;
		try {
			return open(have, row.id, row.sealed);
		} catch {
			return null;
		}
	}

	/** Whether this viewer may be told the name. */
	const tells = (row: Row, sight: TopicSight) =>
		sight === null ||
		(row.ownProject !== null
			? sight.includes(row.ownProject)
			: row.ownerNamed ||
				(row.fromProject !== null && sight.includes(row.fromProject)));

	const linksOf = (factIds: readonly string[]) =>
		factIds.length === 0
			? []
			: db
					.select()
					.from(memoryFactTopic)
					.where(inArray(memoryFactTopic.factId, [...factIds]))
					.all();

	const factOf = (id: string) =>
		db
			.select({
				project: memoryFact.projectId,
				apart: memoryProject.apart,
			})
			.from(memoryFact)
			.leftJoin(memoryProject, eq(memoryProject.id, memoryFact.projectId))
			.where(eq(memoryFact.id, id))
			.get();

	/** Names of projects, repositories and folders: none of them is a subject. */
	const projectNames = () =>
		new Set([
			...db
				.select({ folder: memoryAnswer.folder })
				.from(memoryAnswer)
				.all()
				.flatMap((a) => (a.folder ? [topicKey(repositoryName(a.folder))] : []))
				.filter((name) => name.length > 0),
			...db
				.select({
					name: memoryProject.name,
					repository: memoryProject.repositoryKey,
				})
				.from(memoryProject)
				.all()
				.flatMap((p) => [
					topicKey(p.name),
					...(p.repository ? [topicKey(repositoryName(p.repository))] : []),
				]),
		]);

	/** Whether the name, or some words of it that stand together, is one of these. */
	const namesOne = (name: string, forbidden: Set<string>) => {
		const words = name.split(" ");
		return words.some((_, from) =>
			words
				.slice(from)
				.some((_, more) =>
					forbidden.has(topicKey(words.slice(from, from + more + 1).join(" "))),
				),
		);
	};

	/** The topic of this name among the shared ones, or among a project's own. */
	function find(all: Map<string, Row>, name: string, own: string | null) {
		const hash = hashOf(name);
		const row = [...all.values()].find(
			(r) => r.hash === hash && r.ownProject === own,
		);
		return row && final(all, row);
	}

	function create(
		all: Map<string, Row>,
		name: string,
		values: {
			from: string | null;
			own: string | null;
			ownerNamed: boolean;
			hiddenAt?: number | null;
		},
	): Row {
		const id = newId();
		const row: Row = {
			id,
			sealed: seal(key.ensure(), id, name),
			hash: hashOf(name),
			fromProject: values.from,
			ownProject: values.own,
			ownerNamed: values.ownerNamed,
			mergedInto: null,
			hiddenAt: values.hiddenAt ?? null,
			createdAt: clock(),
		};
		db.insert(memoryTopic).values(row).run();
		all.set(id, row);
		return row;
	}

	const whereLink = (link: Pick<Link, "factId" | "topicId">) =>
		and(
			eq(memoryFactTopic.factId, link.factId),
			eq(memoryFactTopic.topicId, link.topicId),
		);

	function assign(
		factId: string,
		names: readonly string[],
		by: "neod" | "owner",
		sortRun?: string,
	) {
		if (names.length === 0) return;
		const fact = factOf(factId);
		if (!fact) return;
		const own = fact.apart ? fact.project : null;
		db.transaction(() => {
			const all = rows();
			const forbidden = by === "neod" ? projectNames() : new Set<string>();
			for (const value of names) {
				const name = topicName(value);
				if (name === null || namesOne(name, forbidden)) continue;
				const links = linksOf([factId]);
				const topic = find(all, name, own);
				const have =
					topic &&
					links.find((link) => {
						const row = all.get(link.topicId);
						return row && final(all, row).id === topic.id;
					});
				if (have && by === "neod") continue;
				if (have && !have.off) {
					// theirs from here on: taking a run back leaves it
					db.update(memoryFactTopic)
						.set({ by, sortRun: null })
						.where(whereLink(have))
						.run();
					continue;
				}
				const on = links.filter((link) => !link.off).length;
				if (on >= MEMORY_FACT_TOPICS) {
					if (by === "owner")
						throw new NeoError(
							"CONFLICT",
							`A fact has at most ${MEMORY_FACT_TOPICS} topics.`,
						);
					break;
				}
				if (have) {
					db.update(memoryFactTopic)
						.set({ off: false, by, sortRun: null })
						.where(whereLink(have))
						.run();
					continue;
				}
				const to =
					topic ??
					create(all, name, {
						from: fact.project,
						own,
						ownerNamed: by === "owner",
					});
				// a name nobody could be told any more is this project's now: its own facts gave it again
				if (by === "neod" && to.fromProject === null && !to.ownerNamed)
					db.update(memoryTopic)
						.set({ fromProject: fact.project })
						.where(eq(memoryTopic.id, to.id))
						.run();
				db.insert(memoryFactTopic)
					.values({ factId, topicId: to.id, by, sortRun: sortRun ?? null })
					.onConflictDoNothing()
					.run();
			}
		});
	}

	/** Each fact's topics as rows, once each, joined ones as the one they became. Hidden ones are left out. */
	function topicsOf(factIds: readonly string[], sight: TopicSight) {
		const links = linksOf(factIds).filter((link) => !link.off);
		const found = new Map<string, Map<string, Row>>();
		if (links.length === 0) return found;
		const all = rows();
		for (const link of links) {
			const row = all.get(link.topicId);
			if (!row) continue;
			const topic = final(all, row);
			if (topic.hiddenAt !== null || !tells(topic, sight)) continue;
			const of = found.get(link.factId) ?? new Map<string, Row>();
			found.set(link.factId, of.set(topic.id, topic));
		}
		return found;
	}

	const of: Topics["of"] = (factIds, sight) => {
		const names = new Map<string, string | null>();
		const name = (row: Row) => {
			if (!names.has(row.id)) names.set(row.id, nameOf(row));
			return names.get(row.id) as string | null;
		};
		return new Map(
			[...topicsOf(factIds, sight)].map(([factId, topics]) => [
				factId,
				[...topics.values()].flatMap((row) => {
					const is = name(row);
					return is === null ? [] : [{ id: row.id, name: is }];
				}),
			]),
		);
	};

	/** Current facts on topics, with the topic as it is after every joining; `only`: on these rows alone. */
	function onTopics(all: Map<string, Row>, only?: string[]) {
		return db
			.select({
				fact: memoryFactTopic.factId,
				topic: memoryFactTopic.topicId,
				project: memoryFact.projectId,
			})
			.from(memoryFactTopic)
			.innerJoin(memoryFact, eq(memoryFact.id, memoryFactTopic.factId))
			.where(
				and(
					eq(memoryFactTopic.off, false),
					eq(memoryFact.state, "current"),
					only && inArray(memoryFactTopic.topicId, only),
				),
			)
			.all()
			.flatMap((link) => {
				const row = all.get(link.topic);
				return row ? [{ ...link, topic: final(all, row).id }] : [];
			});
	}

	function sweep() {
		db.transaction(() => {
			// what the owner joined or hid is remembered without facts, unless the project that gave the name is gone
			const gone = () =>
				db.$client
					.prepare(
						"delete from memory_topic where not exists (select 1 from memory_fact_topic l where l.topic_id = memory_topic.id) and id not in (select merged_into from memory_topic where merged_into is not null) and ((merged_into is null and hidden_at is null) or (from_project is not null and from_project not in (select id from memory_project)))",
					)
					.run().changes;
			while (gone() > 0);
			const projects = db
				.select({ id: memoryProject.id, apart: memoryProject.apart })
				.from(memoryProject)
				.all();
			const there = new Set(projects.map((p) => p.id));
			const shared = new Set(projects.filter((p) => !p.apart).map((p) => p.id));
			const all = rows();
			const lost = [...all.values()].filter(
				(row) => row.fromProject !== null && !there.has(row.fromProject),
			);
			if (lost.length === 0) return;
			const links = onTopics(all);
			for (const row of lost) {
				const next = links.find(
					(l) =>
						l.topic === row.id && l.project !== null && shared.has(l.project),
				);
				db.update(memoryTopic)
					.set({ fromProject: next?.project ?? null })
					.where(eq(memoryTopic.id, row.id))
					.run();
			}
		});
	}

	/** Moves one link to another topic; where the fact is on that already, the link just goes. */
	function move(link: Link, to: string) {
		db.delete(memoryFactTopic).where(whereLink(link)).run();
		db.insert(memoryFactTopic)
			.values({ ...link, topicId: to })
			.onConflictDoNothing()
			.run();
	}

	function setApart(projectId: string) {
		const project = db
			.select({ apart: memoryProject.apart })
			.from(memoryProject)
			.where(eq(memoryProject.id, projectId))
			.get();
		if (!project) return;
		db.transaction(() => {
			const all = rows();
			const links = db
				.select({ link: memoryFactTopic })
				.from(memoryFactTopic)
				.innerJoin(memoryFact, eq(memoryFact.id, memoryFactTopic.factId))
				.where(eq(memoryFact.projectId, projectId))
				.all()
				.map((row) => row.link);
			const own = project.apart ? projectId : null;
			for (const link of links) {
				const row = all.get(link.topicId);
				if (!row) continue;
				const from = final(all, row);
				if (from.ownProject === own) continue;
				const name = nameOf(from);
				if (name === null) continue;
				const to =
					find(all, name, own) ??
					create(all, name, {
						from: projectId,
						own,
						ownerNamed: from.ownerNamed,
						hiddenAt: from.hiddenAt,
					});
				move(link, to.id);
			}
			if (project.apart)
				// the name came from its words: no other project is told it until its own facts give it again
				db.update(memoryTopic)
					.set({ fromProject: null })
					.where(
						and(
							eq(memoryTopic.fromProject, projectId),
							isNull(memoryTopic.ownProject),
							// what the owner joined or hid is called by nobody, and goes with the project that gave it
							isNull(memoryTopic.mergedInto),
							isNull(memoryTopic.hiddenAt),
						),
					)
					.run();
			sweep();
		});
	}

	const must = (all: Map<string, Row>, id: string) => {
		const row = all.get(id);
		if (!row) throw new NeoError("NOT_FOUND", "No such topic");
		return row;
	};

	return {
		assign,
		of,

		unsort(run) {
			db.delete(memoryFactTopic)
				.where(
					and(
						eq(memoryFactTopic.sortRun, run),
						eq(memoryFactTopic.by, "neod"),
						eq(memoryFactTopic.off, false),
					),
				)
				.run();
			sweep();
		},

		about(factId, sight) {
			const topics = [
				...(topicsOf([factId], sight).get(factId)?.values() ?? []),
			];
			if (topics.length === 0) return [];
			const project = factOf(factId)?.project ?? null;
			const all = rows();
			const shown = new Set(topics.map((row) => row.id));
			const links = onTopics(
				all,
				[...all.values()]
					.filter((row) => shown.has(final(all, row).id))
					.map((row) => row.id),
			);
			return topics.flatMap((row) => {
				const name = nameOf(row);
				if (name === null) return [];
				const others = new Set(
					links
						.filter(
							(l) =>
								l.topic === row.id &&
								l.project !== null &&
								l.project !== project &&
								(sight === null || sight.includes(l.project)),
						)
						.map((l) => l.fact),
				).size;
				return [{ name, others }];
			});
		},

		names(project, sight, limit = NAMES_MAX) {
			const own =
				project !== null &&
				db
					.select({ apart: memoryProject.apart })
					.from(memoryProject)
					.where(eq(memoryProject.id, project))
					.get()?.apart === true
					? project
					: null;
			const all = rows();
			// counted by the database: a call is told names, not facts
			const used = new Map<string, number>();
			for (const { topic, n } of db
				.select({ topic: memoryFactTopic.topicId, n: sql<number>`count(*)` })
				.from(memoryFactTopic)
				.innerJoin(memoryFact, eq(memoryFact.id, memoryFactTopic.factId))
				.where(
					and(
						eq(memoryFactTopic.off, false),
						eq(memoryFact.state, "current"),
						// a name only blocked projects use goes in no call
						sql`(${memoryFact.projectId} is null or ${memoryFact.projectId} not in (select id from memory_project where blocked = 1))`,
					),
				)
				.groupBy(memoryFactTopic.topicId)
				.all()) {
				const row = all.get(topic);
				if (!row) continue;
				const id = final(all, row).id;
				used.set(id, (used.get(id) ?? 0) + n);
			}
			return [...all.values()]
				.filter(
					(row) =>
						row.mergedInto === null &&
						row.hiddenAt === null &&
						row.ownProject === own &&
						// a name no current fact is on is not one that is in use
						used.has(row.id) &&
						tells(row, sight),
				)
				.sort((a, b) => (used.get(b.id) ?? 0) - (used.get(a.id) ?? 0))
				.slice(0, limit)
				.flatMap((row) => nameOf(row) ?? []);
		},

		factsOf(id) {
			const all = rows();
			const under = [...all.values()]
				.filter((row) => final(all, row).id === id)
				.map((row) => row.id);
			return under.length === 0
				? []
				: [...new Set(onTopics(all, under).map((link) => link.fact))];
		},

		links: () => onTopics(rows()),

		list() {
			const all = rows();
			const counts = new Map<string, Map<string | null, Set<string>>>();
			for (const link of onTopics(all)) {
				const of = counts.get(link.topic) ?? new Map();
				counts.set(
					link.topic,
					of.set(
						link.project,
						(of.get(link.project) ?? new Set()).add(link.fact),
					),
				);
			}
			return [...all.values()].flatMap((row) => {
				const name = nameOf(row);
				const of = counts.get(row.id);
				if (row.mergedInto !== null || name === null || !of) return [];
				return [
					{
						id: row.id,
						name,
						hidden: row.hiddenAt !== null,
						joined: [...all.values()]
							.filter((r) => r.id !== row.id && final(all, r).id === row.id)
							.flatMap((r) => {
								const is = nameOf(r);
								return is === null ? [] : [{ id: r.id, name: is }];
							}),
						projects: [...of].map(([project, facts]) => ({
							project,
							facts: facts.size,
						})),
					},
				];
			});
		},

		remove(factId, topicId) {
			const all = rows();
			for (const link of linksOf([factId])) {
				const row = all.get(link.topicId);
				if (row && final(all, row).id === topicId)
					db.update(memoryFactTopic)
						.set({ off: true, by: "owner" })
						.where(whereLink(link))
						.run();
			}
		},

		rename(id, value) {
			const name = topicName(value);
			if (name === null)
				throw new NeoError(
					"INVALID",
					"A topic's name is up to three plain words.",
				);
			const all = rows();
			const row = must(all, id);
			const other = find(all, name, row.ownProject);
			if (other && other.id !== id)
				throw new NeoError(
					"CONFLICT",
					"There is a topic of this name already. Join the two.",
				);
			db.update(memoryTopic)
				.set({
					sealed: seal(key.ensure(), id, name),
					hash: hashOf(name),
					ownerNamed: true,
				})
				.where(eq(memoryTopic.id, id))
				.run();
		},

		merge(id, into) {
			const all = rows();
			const from = final(all, must(all, id));
			const to = final(all, must(all, into));
			if (from.id === to.id || from.ownProject !== to.ownProject)
				throw new NeoError("INVALID", "These two topics cannot be joined.");
			db.update(memoryTopic)
				.set({ mergedInto: to.id })
				.where(eq(memoryTopic.id, from.id))
				.run();
		},

		unmerge(id) {
			db.update(memoryTopic)
				.set({ mergedInto: null })
				.where(eq(memoryTopic.id, id))
				.run();
		},

		hide(id, on) {
			must(rows(), id);
			db.update(memoryTopic)
				.set({ hiddenAt: on ? clock() : null })
				.where(eq(memoryTopic.id, id))
				.run();
		},

		setApart,
		sweep,
	};
}
