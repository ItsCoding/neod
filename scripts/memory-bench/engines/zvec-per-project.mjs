// Zvec (Alibaba, github.com/alibaba/zvec, Node binding @zvec/zvec), one collection per project, in a process of its own.
// Each collection has the vectors, the text with its own BM25 index and the filtered columns; deleting a project destroys
// its collection. A search of all asks every collection and joins the answers: meaning by the scores, which are distances
// and comparable; words by their BM25 scores as they are ("way" `pruned`, the default name, although Zvec leaves no word
// out) or by their places (`byRank`): Zvec tells no word counts, so the scores cannot be corrected. Settings and their
// reasons are in settings.mjs.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
	ZVecCollectionSchema,
	ZVecCreateAndOpen,
	ZVecDataType,
	ZVecIndexType,
	ZVecInitialize,
	ZVecLogLevel,
	ZVecLogType,
	ZVecMetricType,
	ZVecOpen,
	ZVecQuantizeType,
} from "@zvec/zvec";
import { inChild } from "../lib/engine-process.mjs";
import { keepOpen, keyOf } from "../lib/lru.mjs";
import { reciprocalRank } from "../lib/rank.mjs";
import { wordsOf } from "../lib/words.mjs";
import { HYBRID, ZVEC } from "./settings.mjs";

export const open = (dir, dims, options) =>
	inChild(import.meta.url, dir, dims, options);

const COLLECTION = /^p-[0-9a-f]{32}$/;

const byScore = (a, b) => b.score - a.score || a.id - b.id;

const filterOf = ({ kind, since }) =>
	[
		kind === undefined ? undefined : `kind = ${JSON.stringify(kind)}`,
		since === undefined ? undefined : `time >= ${Math.trunc(since)}`,
	]
		.filter(Boolean)
		.join(" and ") || undefined;

const invert = (name, dataType, more) => ({
	name,
	dataType,
	indexParams: { indexType: ZVecIndexType.INVERT, ...more },
});

const schemaOf = (dims) =>
	new ZVecCollectionSchema({
		name: "pieces",
		vectors: {
			name: "vector",
			dataType: ZVecDataType.VECTOR_FP32,
			dimension: dims,
			indexParams: {
				indexType: ZVecIndexType.FLAT,
				metricType: ZVecMetricType.COSINE,
			},
		},
		fields: [
			invert("kind", ZVecDataType.STRING),
			invert("time", ZVecDataType.INT64, { enableRangeOptimization: true }),
			{
				name: "text",
				dataType: ZVecDataType.STRING,
				indexParams: { indexType: ZVecIndexType.FTS, ...ZVEC.text },
			},
		],
	});

/** Zvec reports a refused document in the status of each, not as an error. */
const mustBeDone = (statuses) => {
	const refused = [statuses].flat().find((status) => !status.ok);
	if (refused) throw new Error(`zvec: ${refused.code} ${refused.message}`);
};

let initialised = false;

export const openHere = (
	dir,
	dims,
	{ maxOpen = ZVEC.maxOpen, trainRows = ZVEC.trainRows } = {},
) => {
	// Once in a process. No log files: they would be written beside the program and could hold text.
	if (!initialised)
		ZVecInitialize({
			logType: ZVecLogType.CONSOLE,
			logLevel: ZVecLogLevel.ERROR,
		});
	initialised = true;
	mkdirSync(dir, { recursive: true });
	const names = new Set(
		readdirSync(dir).filter((name) => COLLECTION.test(name)),
	);
	const deleted = new Set();

	const connect = (name) => {
		const path = join(dir, name);
		return existsSync(path)
			? ZVecOpen(path)
			: ZVecCreateAndOpen(path, schemaOf(dims));
	};
	const collections = keepOpen(maxOpen, connect, (collection) =>
		collection.closeSync(),
	);
	// Which collections have the trained index; asked from the schema once.
	const trained = new Map();
	const isTrained = (name) => {
		if (!trained.has(name))
			trained.set(
				name,
				collections.get(name).schema.vector("vector").indexParams?.indexType ===
					ZVecIndexType.IVF,
			);
		return trained.get(name);
	};

	const namesFor = (filter) => {
		if (filter?.project === undefined) return collections.openFirst([...names]);
		const name = keyOf(filter.project);
		return names.has(name) ? [name] : [];
	};

	const query = (name, { filter, ...params }) =>
		collections
			.get(name)
			// Zvec takes no undefined for what may be left out.
			.querySync({ outputFields: [], ...params, ...(filter && { filter }) })
			.map(({ id, score }) => ({ id: Number(id), score }));

	const searchVector = (vector, k, filter = {}) =>
		namesFor(filter)
			.flatMap((name) => {
				const index = isTrained(name);
				return query(name, {
					fieldName: "vector",
					vector,
					topk: k,
					filter: filterOf(filter),
					...(index && {
						params: { indexType: ZVecIndexType.IVF, ...ZVEC.search },
					}),
				}).map(({ id, score }) => ({ id, score: 1 - score }));
			})
			.sort(byScore)
			.slice(0, k);

	const searchText = (text, k, filter = {}, { way = "pruned" } = {}) => {
		const words = wordsOf(text);
		if (!words.length) return [];
		const lists = namesFor(filter).map((name) =>
			query(name, {
				fieldName: "text",
				// Taken literally: nothing in it is read as syntax. Any of the words.
				fts: { matchString: words.join(" ") },
				topk: k,
				filter: filterOf(filter),
			}),
		);
		if (way === "byRank" && lists.length > 1)
			return reciprocalRank(
				lists.map((hits) => hits.map((hit) => hit.id)),
				HYBRID.rrfK,
			).slice(0, k);
		return lists.flat().sort(byScore).slice(0, k);
	};

	const train = (name) => {
		const collection = collections.get(name);
		const rows = collection.stats.docCount;
		if (rows >= trainRows)
			collection.createIndexSync({
				fieldName: "vector",
				indexParams: {
					indexType: ZVecIndexType.IVF,
					metricType: ZVecMetricType.COSINE,
					nList: Math.max(1, Math.round(Math.sqrt(rows))),
					quantizeType: ZVecQuantizeType.INT8,
				},
			});
		trained.delete(name);
		collection.optimizeSync();
	};

	const build = () => {
		for (const name of collections.openFirst([...names])) train(name);
	};

	const foldersLeft = () =>
		[...deleted].filter((name) => existsSync(join(dir, name))).length;

	return {
		insert(rows) {
			const groups = new Map();
			for (const row of rows) {
				if (!groups.has(row.project)) groups.set(row.project, []);
				groups.get(row.project).push(row);
			}
			for (const [project, group] of groups) {
				const name = keyOf(project);
				const collection = collections.get(name);
				names.add(name);
				deleted.delete(name);
				for (let at = 0; at < group.length; at += ZVEC.batch)
					mustBeDone(
						collection.insertSync(
							group
								.slice(at, at + ZVEC.batch)
								.map(({ id, kind, time, text, vector }) => ({
									id: String(id),
									vectors: { vector },
									fields: { kind, time, text },
								})),
						),
					);
			}
		},
		buildIndex: build,
		rebuild: build,
		searchVector,
		searchText,
		searchHybrid(text, vector, k, filter, options) {
			const depth = Math.max(k, HYBRID.candidates);
			const rankings = [
				searchVector(vector, depth, filter),
				searchText(text, depth, filter, options),
			].map((hits) => hits.map((hit) => hit.id));
			return reciprocalRank(rankings, HYBRID.rrfK).slice(0, k);
		},
		deleteProject(project) {
			const name = keyOf(project);
			if (!names.has(name)) return;
			// Destroying closes it.
			const collection = collections.get(name);
			collections.forget(name);
			collection.destroySync();
			names.delete(name);
			trained.delete(name);
			deleted.add(name);
		},
		// Nothing to do: the collection of a deleted project is destroyed.
		compact() {},
		proof() {
			const left = foldersLeft();
			return { deletedRowsLeft: left, projectFilesLeft: left };
		},
		info() {
			let rows = 0;
			let indexed = 0;
			for (const name of collections.openFirst([...names])) {
				rows += collections.get(name).stats.docCount;
				indexed += isTrained(name) ? 1 : 0;
			}
			return {
				rows,
				projects: names.size,
				trained: indexed,
				open: collections.size,
				maxOpen,
				wordWays: ["byRank"],
			};
		},
		close() {
			collections.closeAll();
		},
	};
};
