// SQLite with FTS5 and SQLite's own vector extension vec1, one database per project (lib/per-project.mjs), in a process of
// its own. A small project is searched exactly; a large one through an index trained for it alone, whose candidates the
// full vectors rank again. The extension is built in the Dockerfile. Settings and their reasons are in settings.mjs.
import { inChild } from "../lib/engine-process.mjs";
import { blobOf, filterOf } from "../lib/filter.mjs";
import { openPerProject } from "../lib/per-project.mjs";
import { VEC1 } from "./settings.mjs";

const EXTENSION = "/usr/local/lib/vec1.so";

export const open = (dir, dims, options) =>
	inChild(import.meta.url, dir, dims, options);

// vec1 refuses to train on fewer vectors ("require 512" for codebooks of 256 entries).
const MIN_TRAINING = 512;
// `nprobe` of 1 or more is a number of buckets; this is the most a model can have.
const ALL_BUCKETS = 65_536;

const trainedIn = (db) =>
	db.prepare("select count(*) from trained").pluck().get() > 0;

const vectorsOf = ({ trainRows, quantizer }) => {
	const train = (db, rows) => {
		if (rows < Math.max(trainRows, MIN_TRAINING)) return;
		const nbucket = Math.max(2, Math.round(Math.sqrt(rows)));
		db.prepare("select vec1_config('nthread', ?)").get(VEC1.trainThreads);
		// Every n-th vector, about 100 for each bucket.
		const step = Math.max(1, Math.floor(rows / (100 * nbucket)));
		const model = db
			.prepare(
				`select vec1_train(embedding, ?) from
					(select embedding, row_number() over () as n from vectors) where n % ? = 0`,
			)
			.pluck()
			.get(
				JSON.stringify({
					distance: "cos",
					quantizer,
					codesize: VEC1.codesize,
					nbucket,
				}),
				step,
			);
		db.transaction(() => {
			db.prepare("insert into vectors(cmd, arg) values ('rebuild', ?)").run(
				model,
			);
			db.exec("delete from trained; insert into trained values (1)");
		})();
		db.prepare("select vec1_config('nthread', 1)").get();
	};
	return {
		load(db) {
			db.loadExtension(EXTENSION);
		},
		create(db) {
			// `trained` has a row once the file has its own model.
			db.exec(`
				create virtual table vectors using vec1(embedding, kind, time);
				create table trained(yes integer);
			`);
			db.prepare("insert into vectors(cmd, arg) values ('rebuild', ?)").run(
				'{index: "flat", distance: "cos"}',
			);
		},
		connect(db) {
			const add = db.prepare(
				"insert into vectors(rowid, embedding, kind, time) values (?, ?, ?, ?)",
			);
			const trained = () => trainedIn(db);
			// One prepared statement per shape of search.
			const searches = new Map();
			const searching = (sql) => {
				if (!searches.has(sql)) searches.set(sql, db.prepare(sql));
				return searches.get(sql);
			};
			return {
				add(id, kind, time, vector) {
					add.run(BigInt(id), blobOf(vector), kind, BigInt(time));
				},
				search(vector, k, filter) {
					const { sql, values } = filterOf(filter);
					const where = sql ? ` where${sql.slice(" and".length)}` : "";
					const blob = blobOf(vector);
					// Ranked again by the full vectors: `rerank × k` from the buckets looked at.
					const fromIndex = (nprobe) =>
						searching(
							`select rowid as id, vec1_cos_distance(embedding, ?) as distance from vectors(?, ?)${where}
								order by distance limit ?`,
						).all(
							blob,
							blob,
							JSON.stringify({ K: k * VEC1.rerank, nprobe }),
							...values,
							k,
						);
					let rows;
					if (!trained())
						rows = searching(
							`select rowid as id, distance from vectors(?, ?)${where}`,
						).all(blob, JSON.stringify({ K: k }), ...values);
					else {
						rows = fromIndex(VEC1.nprobe);
						// A filter may leave the few buckets with less than was asked for: then all are looked at.
						if (where && rows.length < k) rows = fromIndex(ALL_BUCKETS);
					}
					// vec1's cosine distance is 1 minus the cosine.
					return rows.map(({ id, distance }) => ({ id, score: 1 - distance }));
				},
			};
		},
		buildIndex: train,
		rebuild: train,
		info: (db) => ({
			vec1: db.prepare("select vec1_info()").pluck().get(),
			trained: trainedIn(db) ? 1 : 0,
		}),
	};
};

export const openHere = (
	dir,
	dims,
	{ trainRows = VEC1.trainRows, quantizer = VEC1.quantizer, ...options } = {},
) => openPerProject(dir, dims, vectorsOf({ trainRows, quantizer }), options);
