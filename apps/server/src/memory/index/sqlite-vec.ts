import { createRequire } from "node:module";
import {
	blobOf,
	conditionsOf,
	perProjectStore,
	statementsOf,
	type VectorPart,
} from "./per-project.js";
import type { StoreKind } from "./store.js";

// The store on the sqlite-vec extension, one database per project (per-project.ts): the other store kept beside the one in
// use (engine.ts), slower and longer in use elsewhere. One bit per number picks the candidates, the full vectors rank them
// again. Its package is a development dependency: who names this store in engine.ts moves it to the dependencies.

/** Candidates for each result asked for, the most sqlite-vec takes, and its vectors in one block of a new file. */
const COARSE = 8;
const MOST_CANDIDATES = 4096;
const CHUNK = 256;

const require = createRequire(import.meta.url);

const coarseTable = (dims: number) =>
	`CREATE VIRTUAL TABLE coarse USING vec0(id integer primary key, kind text, time integer, device text, bits bit[${dims}], chunk_size=${CHUNK})`;

function sqliteVecPart(): VectorPart {
	return {
		name: "sqlite-vec-per-project",
		version: "0.1.9/1",
		load(db) {
			// only when this store is used: it is not part of a release otherwise
			(require("sqlite-vec") as { load(to: unknown): void }).load(db);
		},
		create(db, dims) {
			db.exec(
				`CREATE TABLE full (id INTEGER PRIMARY KEY, vector BLOB NOT NULL); ${coarseTable(dims)};`,
			);
		},
		index(db) {
			const sql = statementsOf(db);
			return {
				add(id, { kind, at, device }, vector) {
					const blob = blobOf(vector);
					sql("INSERT INTO full (id, vector) VALUES (?, ?)").run(id, blob);
					// vec0 takes whole numbers only as BigInt
					sql(
						"INSERT INTO coarse (id, kind, time, device, bits) VALUES (?, ?, ?, ?, vec_quantize_binary(?))",
					).run(BigInt(id), kind, BigInt(at), device, blob);
				},
				remove(id) {
					sql("DELETE FROM full WHERE id = ?").run(id);
					sql("DELETE FROM coarse WHERE id = ?").run(BigInt(id));
				},
				scrub() {
					// a block keeps the bits of a deleted row: the table is made again from the full vectors
					const made = db
						.prepare("SELECT sql FROM sqlite_master WHERE name = 'coarse'")
						.pluck()
						.get() as string;
					const dims = Number(/bit\[(\d+)\]/.exec(made)?.[1]);
					db.exec(`DROP TABLE coarse; ${coarseTable(dims)};`);
					db.prepare(
						"INSERT INTO coarse (id, kind, time, device, bits) SELECT f.id, p.kind, p.at, p.device, vec_quantize_binary(f.vector) FROM full f JOIN pieces p ON p.id = f.id",
					).run();
					// statements on the table that was dropped are of no use any more
					sql.forget();
				},
				nearest(vector, k, filter) {
					const { sql: conditions, values } = conditionsOf(filter, {
						device: "device",
						at: "time",
						kind: "kind",
					});
					const where = conditions ? ` AND ${conditions}` : "";
					const blob = blobOf(vector);
					const found = sql(
						`WITH near AS (SELECT id FROM coarse WHERE bits MATCH vec_quantize_binary(?) AND k = ?${where})
						SELECT full.id AS id, vec_distance_l2(full.vector, ?) AS distance FROM near JOIN full ON full.id = near.id ORDER BY distance LIMIT ?`,
					).all(
						blob,
						Math.min(MOST_CANDIDATES, k * COARSE),
						...values,
						blob,
						k,
					) as { id: number; distance: number }[];
					// the cosine of two vectors of length 1, from their distance
					return found.map(({ id, distance }) => ({
						id,
						score: 1 - distance ** 2 / 2,
					}));
				},
			};
		},
	};
}

export const sqliteVecStore = ({
	maxOpen,
}: {
	maxOpen?: number;
} = {}): StoreKind => perProjectStore(sqliteVecPart(), { maxOpen });
