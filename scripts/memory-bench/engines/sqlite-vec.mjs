// SQLite with sqlite-vec and FTS5, in a process of its own: its searches are synchronous, so neod could not run them beside
// everything else in its own. Two forms: "exact" compares a search with every vector; "bit" (the small form) picks by one bit
// per number and ranks those again with the full vectors. Settings and their reasons are in settings.mjs.
//
// Words: very common ones are left out of a search (`way: "plain"` keeps them), see lib/words.mjs.
//
// Deleting: `secure_delete` overwrites what is deleted with zeros, the FTS5 option `secure-delete` takes the words out of the
// word index instead of only noting that they are gone, and `compact` empties the write-ahead log.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { inChild } from "../lib/engine-process.mjs";
import { wordCounts } from "../lib/fts.mjs";
import { anyOf, reciprocalRank } from "../lib/rank.mjs";
import { withoutCommon, wordsOf } from "../lib/words.mjs";
import { HYBRID, SQLITE_VEC, WORDS } from "./settings.mjs";

export const open = (dir, dims, options) =>
	inChild(import.meta.url, dir, dims, options);

const blobOf = (vector) =>
	Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);

/** The filter as SQL on `table`, and the values it takes. */
const filterOf = (filter = {}, table = "") => {
	const parts = [
		["project", "=", filter.project],
		["kind", "=", filter.kind],
		[
			"time",
			">=",
			filter.since === undefined ? undefined : BigInt(filter.since),
		],
	].filter(([, , value]) => value !== undefined);
	return {
		sql: parts
			.map(([column, operator]) => ` and ${table}${column} ${operator} ?`)
			.join(""),
		values: parts.map(([, , value]) => value),
	};
};

export const openHere = (dir, dims, { form = "exact", prune = WORDS } = {}) => {
	const bit = form === "bit";
	mkdirSync(dir, { recursive: true });
	const db = new Database(join(dir, "index.db"));
	sqliteVec.load(db);
	db.pragma("journal_mode = WAL");
	db.pragma("synchronous = NORMAL");
	db.pragma("secure_delete = ON");
	if (!db.prepare("select 1 from sqlite_master where name = 'pieces'").get()) {
		db.exec(`
			create table pieces(id integer primary key, project text not null, kind text not null, time integer not null,
				text text not null);
			create index pieces_project on pieces(project);
			create virtual table words using fts5(text, content='pieces', content_rowid='id',
				tokenize='${SQLITE_VEC.tokenize}');
			create virtual table vectors using vec0(id integer primary key, project text partition key, kind text,
				time integer, embedding float[${dims}]${bit ? `, embedding_coarse bit[${dims}]` : ""});
		`);
		db.prepare(
			"insert into words(words, rank) values('secure-delete', 1)",
		).run();
	}

	const addPiece = db.prepare("insert into pieces values (?, ?, ?, ?, ?)");
	const addWords = db.prepare("insert into words(rowid, text) values (?, ?)");
	const addVector = db.prepare(
		bit
			? "insert into vectors(id, project, kind, time, embedding, embedding_coarse) values (?, ?, ?, ?, ?, vec_quantize_binary(?))"
			: "insert into vectors(id, project, kind, time, embedding) values (?, ?, ?, ?, ?)",
	);
	const insert = db.transaction((rows) => {
		for (const { id, project, kind, time, text, vector } of rows) {
			addPiece.run(id, project, kind, time, text);
			addWords.run(id, text);
			const blob = blobOf(vector);
			// vec0 takes whole numbers only as BigInt.
			addVector.run(
				BigInt(id),
				project,
				kind,
				BigInt(time),
				blob,
				...(bit ? [blob] : []),
			);
		}
	});

	const counts = wordCounts(db);
	let total = db.prepare("select count(*) from pieces").pluck().get();

	// One prepared statement per shape of filter.
	const statements = new Map();
	const statement = (sql) => {
		if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
		return statements.get(sql);
	};

	const searchVector = (vector, k, filter) => {
		const { sql, values } = filterOf(filter);
		const blob = blobOf(vector);
		const rows = bit
			? statement(
					`with coarse as (select id, embedding from vectors
						where embedding_coarse match vec_quantize_binary(?) and k = ?${sql})
					select id, vec_distance_l2(embedding, ?) as distance from coarse order by distance limit ?`,
				).all(
					blob,
					Math.min(SQLITE_VEC.maxK, k * SQLITE_VEC.coarseFactor),
					...values,
					blob,
					k,
				)
			: statement(
					`select id, distance from vectors where embedding match ? and k = ?${sql} order by distance`,
				).all(blob, k, ...values);
		// The cosine of two vectors of length 1, from their distance.
		return rows.map(({ id, distance }) => ({
			id,
			score: 1 - distance ** 2 / 2,
		}));
	};

	const searchText = (text, k, filter, { way = "pruned" } = {}) => {
		let words = wordsOf(text);
		if (way !== "plain") words = withoutCommon(words, counts.df, total, prune);
		const query = anyOf(words);
		if (!query) return [];
		const { sql, values } = filterOf(filter, "p.");
		const joined = sql ? " join pieces p on p.id = words.rowid" : "";
		return statement(
			`select words.rowid as id, -words.rank as score from words${joined}
				where words match ?${sql} order by words.rank limit ?`,
		).all(query, ...values, k);
	};

	const remove = db.transaction((project) => {
		const unword = db.prepare(
			"insert into words(words, rowid, text) values ('delete', ?, ?)",
		);
		const unvector = db.prepare("delete from vectors where id = ?");
		const rows = db
			.prepare("select id, text from pieces where project = ?")
			.all(project);
		for (const { id, text } of rows) {
			unword.run(id, text);
			unvector.run(BigInt(id));
		}
		db.prepare("delete from pieces where project = ?").run(project);
	});

	const count = (table) =>
		db.prepare(`select count(*) from ${table}`).pluck().get();

	return {
		insert(rows) {
			insert(rows);
			total += rows.length;
			counts.changed(rows.length, total);
		},
		buildIndex() {
			db.exec("insert into words(words) values('optimize')");
			db.pragma("wal_checkpoint(TRUNCATE)");
		},
		rebuild() {
			db.exec("insert into words(words) values('rebuild')");
			db.exec("vacuum");
			db.pragma("wal_checkpoint(TRUNCATE)");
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
			remove(project);
			total = count("pieces");
			counts.clear();
		},
		compact() {
			db.pragma("wal_checkpoint(TRUNCATE)");
		},
		proof() {
			return {
				// Vectors whose piece is gone.
				deletedRowsLeft: count("vectors") - count("pieces"),
				freePages: db.pragma("freelist_count", { simple: true }),
				secureDelete: db.pragma("secure_delete", { simple: true }),
			};
		},
		info() {
			return {
				rows: count("pieces"),
				form,
				wordWays: ["plain"],
				...db
					.prepare(
						"select sqlite_version() as sqlite, vec_version() as sqliteVec",
					)
					.get(),
			};
		},
		close() {
			db.close();
		},
	};
};
