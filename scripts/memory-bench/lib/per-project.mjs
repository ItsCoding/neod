// One SQLite database per project, with the text, the word index (FTS5) and, from `vectors`, the vector index. Deleting a
// project is closing and removing its files; a search of one project looks at that project only. A search of all asks every
// file and joins the answers:
// - meaning, by the distances, which are comparable between files;
// - words, whose BM25 scores are not (each file counts its own words): each file gives its best, and these are ranked
//   again with the counts of all files added up ("way" `pruned`, the default, and `plain` with every word), or, to
//   compare, joined by their places (`byRank`).
//
// `vectors` is what differs between the engines:
// `{ load(db), create(db, dims), connect(db) => { add(id, kind, time, vector), search(vector, k, filter) }, buildIndex(db,
// rows, dims), rebuild(db, rows, dims), info(db) }`. Numbers that `info` gives are added up over the files.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
	HYBRID,
	PER_PROJECT,
	SQLITE_VEC,
	WORDS,
} from "../engines/settings.mjs";
import { filterOf } from "./filter.mjs";
import { vocabularyOf, wordCounts } from "./fts.mjs";
import { keepOpen, keyOf } from "./lru.mjs";
import { queriesOf, reciprocalRank } from "./rank.mjs";
import { bm25, tokensOf, withoutCommon, wordsOf } from "./words.mjs";

const DATABASE = /^p-[0-9a-f]{32}\.db$/;
const SUFFIXES = ["", "-wal", "-shm"];

const fileOf = (project) => `${keyOf(project)}.db`;

const byScore = (a, b) => b.score - a.score || a.id - b.id;

export const openPerProject = (
	dir,
	dims,
	vectors,
	{ maxOpen = PER_PROJECT.maxOpen, prune = WORDS } = {},
) => {
	mkdirSync(dir, { recursive: true });
	const files = new Set(readdirSync(dir).filter((name) => DATABASE.test(name)));
	const deleted = new Set();

	const connect = (file) => {
		const db = new Database(join(dir, file));
		vectors.load(db);
		db.pragma("journal_mode = WAL");
		db.pragma("synchronous = NORMAL");
		db.pragma("secure_delete = ON");
		db.pragma(`cache_size = -${PER_PROJECT.cacheKiB}`);
		if (!db.prepare("select 1 from sqlite_master where name = 'meta'").get())
			db.transaction(() => {
				db.exec(`
					create table pieces(id integer primary key, kind text not null, time integer not null,
						tokens integer not null, text text not null);
					create virtual table words using fts5(text, content='pieces', content_rowid='id',
						tokenize='${SQLITE_VEC.tokenize}');
					create table meta(rows integer not null, tokens integer not null);
					insert into meta values (0, 0);
				`);
				db.prepare(
					"insert into words(words, rank) values('secure-delete', 1)",
				).run();
				vectors.create(db, dims);
			})();

		const statements = new Map();
		const statement = (sql) => {
			if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
			return statements.get(sql);
		};
		let index;
		let vocabulary;
		return {
			db,
			statement,
			get vectors() {
				index ??= vectors.connect(db);
				return index;
			},
			count(token) {
				vocabulary ??= vocabularyOf(db);
				return vocabulary(token);
			},
		};
	};
	const connections = keepOpen(maxOpen, connect, ({ db }) => db.close());

	// What is known of a file without opening it again: its pieces, their tokens and how many have a word.
	const known = new Map();
	const statsOf = (file) => {
		let stats = known.get(file);
		if (!stats) {
			const meta = connections.get(file).statement("select * from meta").get();
			stats = {
				...meta,
				words: wordCounts((token) => connections.get(file).count(token)),
			};
			known.set(file, stats);
		}
		return stats;
	};

	/** The files a search looks at. */
	const filesFor = (filter) => {
		if (filter?.project === undefined) return connections.openFirst([...files]);
		const file = fileOf(filter.project);
		return files.has(file) ? [file] : [];
	};

	const insertInto = (file, rows) => {
		const connection = connections.get(file);
		files.add(file);
		const { db, statement } = connection;
		const addPiece = statement("insert into pieces values (?, ?, ?, ?, ?)");
		const addWords = statement("insert into words(rowid, text) values (?, ?)");
		let added = 0;
		db.transaction(() => {
			for (const { id, kind, time, text, vector } of rows) {
				const tokens = tokensOf(text).length;
				added += tokens;
				addPiece.run(id, kind, time, tokens, text);
				addWords.run(id, text);
				connection.vectors.add(id, kind, time, vector);
			}
			statement("update meta set rows = rows + ?, tokens = tokens + ?").run(
				rows.length,
				added,
			);
		})();
		const stats = known.get(file);
		if (stats) {
			stats.rows += rows.length;
			stats.tokens += added;
			stats.words.changed(rows.length, stats.rows);
		}
	};

	const searchVector = (vector, k, filter = {}) => {
		const { project, ...rest } = filter;
		const hits = filesFor(filter).flatMap((file) =>
			connections.get(file).vectors.search(vector, k, rest),
		);
		return hits.sort(byScore).slice(0, k);
	};

	/** The best `k` of one file for the queries by its own BM25, with `columns` of the pieces. */
	const matches = (file, queries, k, filter, columns = "") => {
		const { sql, values } = filterOf(
			{ kind: filter.kind, since: filter.since },
			"p.",
		);
		const best = `select words.rowid as id, -words.rank as score from words${sql ? " join pieces p on p.id = words.rowid" : ""}
			where words match ?${sql} order by words.rank limit ?`;
		const statement = connections
			.get(file)
			.statement(
				columns
					? `select m.id as id, m.score as score, ${columns} from (${best}) m join pieces p on p.id = m.id`
					: best,
			);
		return queries
			.flatMap((query) => statement.all(query, ...values, k))
			.sort(byScore)
			.slice(0, k);
	};

	const searchText = (text, k, filter = {}, { way = "pruned" } = {}) => {
		const words = wordsOf(text);
		const searched = filesFor(filter);
		if (!words.length || !searched.length) return [];
		// File by file, and all words of one at once: going through the files once for each word would open each of them
		// that often when there are more than are held open.
		const counted = new Map(words.map((word) => [word, 0]));
		let total = 0;
		let tokensInAll = 0;
		const having = new Map();
		for (const file of searched) {
			const stats = statsOf(file);
			total += stats.rows;
			tokensInAll += stats.tokens;
			const has = new Set();
			for (const word of words) {
				const count = stats.words.df(word);
				if (!count) continue;
				counted.set(word, counted.get(word) + count);
				has.add(word);
			}
			having.set(file, has);
		}
		const df = (word) => counted.get(word) ?? 0;
		const choosing =
			way === "plain" ? words : withoutCommon(words, df, total, prune);
		if (!choosing.length) return [];
		const queries = queriesOf(words, choosing);
		// One project: its own counts are the right ones.
		if (searched.length === 1) return matches(searched[0], queries, k, filter);

		// The files that are open now first: they are those just counted last.
		const holding = connections.openFirst(
			searched.filter((file) =>
				choosing.some((word) => having.get(file).has(word)),
			),
		);
		const depth = k + PER_PROJECT.wordExtra;
		if (way === "byRank")
			return reciprocalRank(
				holding.map((file) =>
					matches(file, queries, depth, filter).map((hit) => hit.id),
				),
				HYBRID.rrfK,
			).slice(0, k);
		const counts = { total, averageTokens: tokensInAll / total, df };
		return holding
			.flatMap((file) =>
				matches(file, queries, depth, filter, "p.text, p.tokens"),
			)
			.map(({ id, text: found, tokens }) => ({
				id,
				score: bm25(words, tokensOf(found), tokens, counts),
			}))
			.sort(byScore)
			.slice(0, k);
	};

	const everyFile = (work) => {
		for (const file of connections.openFirst([...files])) {
			const connection = connections.get(file);
			work(connection.db, statsOf(file).rows);
			connection.db.pragma("wal_checkpoint(TRUNCATE)");
		}
	};

	const filesLeft = () =>
		[...deleted]
			.flatMap((file) => SUFFIXES.map((suffix) => join(dir, file + suffix)))
			.filter((path) => existsSync(path)).length;

	return {
		insert(rows) {
			const groups = new Map();
			for (const row of rows) {
				if (!groups.has(row.project)) groups.set(row.project, []);
				groups.get(row.project).push(row);
			}
			for (const [project, group] of groups) {
				const file = fileOf(project);
				deleted.delete(file);
				insertInto(file, group);
			}
		},
		buildIndex() {
			everyFile((db, rows) => {
				db.exec("insert into words(words) values('optimize')");
				vectors.buildIndex(db, rows, dims);
			});
		},
		rebuild() {
			everyFile((db, rows) => {
				db.exec("insert into words(words) values('rebuild')");
				vectors.rebuild(db, rows, dims);
				db.exec("vacuum");
			});
		},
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
			const file = fileOf(project);
			if (!files.has(file)) return;
			connections.drop(file);
			for (const suffix of SUFFIXES)
				rmSync(join(dir, file + suffix), { force: true });
			files.delete(file);
			known.delete(file);
			deleted.add(file);
		},
		// Nothing to do: the files of a deleted project are gone.
		compact() {},
		proof() {
			const left = filesLeft();
			// A file of a deleted project that is still there is taken as rows of it that are.
			return { deletedRowsLeft: left, projectFilesLeft: left };
		},
		info() {
			const info = { rows: 0, projects: files.size, maxOpen };
			for (const file of connections.openFirst([...files])) {
				info.rows += statsOf(file).rows;
				const { db } = connections.get(file);
				info.sqlite ??= db.prepare("select sqlite_version()").pluck().get();
				for (const [key, value] of Object.entries(vectors.info(db)))
					info[key] =
						typeof value === "number" ? (info[key] ?? 0) + value : value;
			}
			return { ...info, open: connections.size, wordWays: ["plain", "byRank"] };
		},
		close() {
			connections.closeAll();
		},
	};
};
