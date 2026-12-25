// LanceDB, in a process of its own. Settings and their reasons are in settings.mjs.
//
// Deleting: LanceDB only marks deleted rows, and compaction rewrites a fragment on its own only when more than 10 % of it is
// deleted; the Node API has no setting for that share, and old versions and the word index keep the text too. `compact`
// therefore copies what is left into a new table, builds its indexes and drops the old one whenever deleted rows remain.
import * as lancedb from "@lancedb/lancedb";
import * as arrow from "apache-arrow";
import { inChild } from "../lib/engine-process.mjs";
import { HYBRID, LANCEDB } from "./settings.mjs";

export const open = (dir, dims) => inChild(import.meta.url, dir, dims);

const COLUMNS = ["id", "project", "kind", "time", "text", "vector"];
const COPY_ROWS = 10_000;

const vectorType = (dims) =>
	new arrow.FixedSizeList(
		dims,
		new arrow.Field("item", new arrow.Float32(), true),
	);

const schemaOf = (dims) =>
	new arrow.Schema(
		[
			["id", new arrow.Int32()],
			["project", new arrow.Utf8()],
			["kind", new arrow.Utf8()],
			["time", new arrow.Float64()],
			["text", new arrow.Utf8()],
			["vector", vectorType(dims)],
		].map(([name, type]) => new arrow.Field(name, type, true)),
	);

const toArrow = (rows, dims) => {
	const numbers = new Float32Array(rows.length * dims);
	for (const [i, row] of rows.entries()) numbers.set(row.vector, i * dims);
	const vector = arrow.makeData({
		type: vectorType(dims),
		length: rows.length,
		child: arrow.makeData({ type: new arrow.Float32(), data: numbers }),
	});
	const strings = (name) =>
		arrow.vectorFromArray(
			rows.map((row) => row[name]),
			new arrow.Utf8(),
		);
	return new arrow.Table({
		id: arrow.makeVector(Int32Array.from(rows, (row) => row.id)),
		project: strings("project"),
		kind: strings("kind"),
		time: arrow.makeVector(Float64Array.from(rows, (row) => row.time)),
		text: strings("text"),
		vector: new arrow.Vector([vector]),
	});
};

const quoted = (value) => `'${String(value).replaceAll("'", "''")}'`;

const whereOf = ({ project, kind, since } = {}) =>
	[
		project !== undefined && `project = ${quoted(project)}`,
		kind !== undefined && `kind = ${quoted(kind)}`,
		since !== undefined && `time >= ${Number(since)}`,
	]
		.filter(Boolean)
		.join(" AND ");

export const openHere = async (dir, dims) => {
	const db = await lancedb.connect(dir);
	const join = await lancedb.rerankers.RRFReranker.create(HYBRID.rrfK);
	// A rewrite makes a table with the next number.
	const numberOf = (name) => Number(name.match(/^pieces_(\d+)$/)?.[1] ?? 0);
	let number = Math.max(0, ...(await db.tableNames()).map(numberOf));
	let table = number
		? await db.openTable(`pieces_${number}`)
		: await db.createEmptyTable(`pieces_${++number}`, schemaOf(dims));

	// Merges small fragments, takes new rows into the indexes and removes every older version. Only this process writes.
	const tidy = () =>
		table.optimize({ cleanupOlderThan: new Date(), deleteUnverified: true });

	const createIndexes = async () => {
		if ((await table.countRows()) >= LANCEDB.minRowsForVectorIndex)
			await table.createIndex("vector", {
				config: lancedb.Index.ivfPq({
					distanceType: LANCEDB.distanceType,
					numSubVectors: Math.floor(dims / LANCEDB.dimsPerSubVector),
				}),
			});
		await table.createIndex("text", {
			config: lancedb.Index.fts(LANCEDB.fts),
		});
		for (const [column, kind] of Object.entries(LANCEDB.scalarIndexes))
			await table.createIndex(column, { config: lancedb.Index[kind]() });
	};

	const rewrite = async () => {
		const old = table;
		const fresh = await db.createEmptyTable(
			`pieces_${number + 1}`,
			await old.schema(),
		);
		// One add per batch: Arrow refuses to make one table of several batches of a query. `execute` is what iterating the
		// query does (which gives 1024 rows at a time); it is not in the public types.
		for await (const batch of old
			.query()
			.select(COLUMNS)
			.execute({ maxBatchLength: COPY_ROWS }))
			if (batch.numRows) await fresh.add(new arrow.Table(batch));
		old.close();
		table = fresh;
		await createIndexes();
		await db.dropTable(`pieces_${number++}`);
		await tidy();
	};

	const run = async (query, k, filter) => {
		const where = whereOf(filter);
		return (where ? query.where(where) : query).limit(k).toArray();
	};
	const nearest = (query, vector) =>
		query
			.nearestTo(vector)
			.distanceType(LANCEDB.distanceType)
			.refineFactor(LANCEDB.refineFactor)
			.nprobes(LANCEDB.nprobes);
	const words = (query, text) =>
		query.fullTextSearch(new lancedb.MatchQuery(text, "text"));

	return {
		async insert(rows) {
			if (rows.length) await table.add(toArrow(rows, dims));
		},
		async buildIndex() {
			await tidy();
			await createIndexes();
			await tidy();
		},
		async rebuild() {
			await createIndexes();
			await tidy();
		},
		async searchVector(vector, k, filter) {
			const query = nearest(table.query(), vector).select(["id", "_distance"]);
			// The dot distance is 1 - the dot product.
			return (await run(query, k, filter)).map((row) => ({
				id: row.id,
				score: 1 - row._distance,
			}));
		},
		async searchText(text, k, filter) {
			const query = words(table.query(), text).select(["id", "_score"]);
			return (await run(query, k, filter)).map((row) => ({
				id: row.id,
				score: row._score,
			}));
		},
		// LanceDB's own join of both (RRFReranker), over more candidates than asked for.
		async searchHybrid(text, vector, k, filter) {
			const query = words(nearest(table.query(), vector), text)
				.rerank(join)
				.select(["id"]);
			const depth = Math.max(k, HYBRID.candidates);
			return (await run(query, depth, filter))
				.slice(0, k)
				.map((row) => ({ id: row.id, score: row._relevance_score }));
		},
		async deleteProject(project) {
			await table.delete(`project = ${quoted(project)}`);
		},
		async compact() {
			await tidy();
			if ((await table.stats()).numDeletedRows > 0) await rewrite();
		},
		async proof() {
			const stats = await table.stats();
			return {
				deletedRowsLeft: stats.numDeletedRows,
				tables: (await db.tableNames()).length,
				versions: (await table.listVersions()).length,
			};
		},
		async info() {
			const indexes = await table.listIndices();
			return {
				rows: await table.countRows(),
				fragments: (await table.stats()).fragmentStats.numFragments,
				indexes: await Promise.all(
					indexes.map(async ({ name, indexType }) => ({
						name,
						indexType,
						unindexedRows: (await table.indexStats(name))?.numUnindexedRows,
					})),
				),
			};
		},
		close() {
			table.close();
			db.close();
		},
	};
};
