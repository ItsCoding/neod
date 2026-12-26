// SQLite with FTS5 and sqlite-vec, one database per project (lib/per-project.mjs), in a process of its own. Vectors: one
// bit per number picks the candidates, the full vectors rank them again. Settings and their reasons are in settings.mjs.
import * as sqliteVec from "sqlite-vec";
import { inChild } from "../lib/engine-process.mjs";
import { blobOf, filterOf } from "../lib/filter.mjs";
import { openPerProject } from "../lib/per-project.mjs";
import { SQLITE_PER_PROJECT } from "./settings.mjs";

export const open = (dir, dims, options) =>
	inChild(import.meta.url, dir, dims, options);

const vectors = {
	load: sqliteVec.load,
	create(db, dims) {
		db.exec(`
			create table full(id integer primary key, vector blob not null);
			create virtual table coarse using vec0(id integer primary key, kind text, time integer, bits bit[${dims}],
				chunk_size=${SQLITE_PER_PROJECT.chunkSize});
		`);
	},
	connect(db) {
		const addFull = db.prepare("insert into full values (?, ?)");
		const addBits = db.prepare(
			"insert into coarse(id, kind, time, bits) values (?, ?, ?, vec_quantize_binary(?))",
		);
		// One prepared statement per shape of filter.
		const searches = new Map();
		const searching = (sql) => {
			if (!searches.has(sql))
				searches.set(
					sql,
					db.prepare(
						`with near as (select id from coarse where bits match vec_quantize_binary(?) and k = ?${sql})
						select full.id as id, vec_distance_l2(full.vector, ?) as distance
							from near join full on full.id = near.id order by distance limit ?`,
					),
				);
			return searches.get(sql);
		};
		return {
			add(id, kind, time, vector) {
				const blob = blobOf(vector);
				addFull.run(id, blob);
				// vec0 takes whole numbers only as BigInt.
				addBits.run(BigInt(id), kind, BigInt(time), blob);
			},
			search(vector, k, filter) {
				const { sql, values } = filterOf(filter);
				const blob = blobOf(vector);
				const candidates = Math.min(
					SQLITE_PER_PROJECT.maxK,
					k * SQLITE_PER_PROJECT.coarseFactor,
				);
				// The cosine of two vectors of length 1, from their distance.
				return searching(sql)
					.all(blob, candidates, ...values, blob, k)
					.map(({ id, distance }) => ({ id, score: 1 - distance ** 2 / 2 }));
			},
		};
	},
	// Nothing to train: every search looks at every bit.
	buildIndex() {},
	rebuild() {},
	info: (db) => ({
		sqliteVec: db.prepare("select vec_version()").pluck().get(),
	}),
};

export const openHere = (dir, dims, options) =>
	openPerProject(dir, dims, vectors, options);
