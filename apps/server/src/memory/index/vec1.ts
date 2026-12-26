import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import {
	blobOf,
	conditionsOf,
	type Improvement,
	perProjectStore,
	statementsOf,
	type VectorPart,
} from "./per-project.js";
import type { StoreKind } from "./store.js";

// The store on SQLite's own vector extension vec1, one database per project (per-project.ts). A small project is searched
// exactly; a large one through an index trained for it alone, whose candidates the full vectors rank again. The extension
// is compiled by install/release/build-vec1.sh.

/** The same depth from the source (`dist/…`): `apps/server/native` and `app/native` of a release. */
export const VEC1_EXTENSION = fileURLToPath(
	new URL("../../../native/vec1.so", import.meta.url),
);
/** From so many vectors a project's index is trained, and again when they have doubled. */
const TRAIN_ROWS = 20_000;
/** vec1 refuses to train on fewer. */
const MIN_TRAIN_ROWS = 512;
/**
 * Candidates ranked again for each result asked for, and the share of the buckets looked at. Measured with a million pieces: in a
 * project of 300,000 these find 94 % of the exact ten nearest (10 and 0.05, vec1's own share, find 69 %) for 5 ms more.
 */
const RERANK = 100;
const PROBE = 0.3;
/** A number of buckets that is all of any index. */
const ALL_BUCKETS = 65_536;
const FLAT = '{index: "flat", distance: "cos"}';

const CHILD = fileURLToPath(
	new URL(
		// the source is what the tests run
		import.meta.url.endsWith(".ts") ? "./train-child.ts" : "./train-child.js",
		import.meta.url,
	),
);

function training(
	file: string,
	extension: string,
	claim: () => void,
	failed: () => void,
): Improvement {
	const child = spawn(
		process.execPath,
		[
			CHILD,
			file,
			extension,
			String(Math.max(1, Math.min(4, availableParallelism() - 1))),
		],
		{ stdio: ["ignore", "ignore", "ignore", "ipc"] },
	);
	let stopped = false;
	child.on("message", () => {
		claim();
		child.send("go");
	});
	const done = new Promise<void>((resolve) => {
		child.on("error", () => resolve());
		child.on("exit", (code) => {
			if (code !== 0 && !stopped) failed();
			resolve();
		});
	});
	return {
		done,
		stop() {
			stopped = true;
			child.kill("SIGKILL");
		},
	};
}

function vec1Part(extension: string, trainRows: number): VectorPart {
	/** Files whose training failed: not tried again by this process. */
	const given = new Set<string>();
	return {
		name: "vec1-per-project",
		version: "0.8/1",
		load(db) {
			db.loadExtension(extension);
		},
		create(db) {
			// `trained` has a row, with the number of vectors, once the file has an index of its own
			db.exec(`
				CREATE VIRTUAL TABLE vectors USING vec1(embedding, kind, time, device);
				CREATE TABLE trained (rows INTEGER NOT NULL);
			`);
			db.prepare("INSERT INTO vectors (cmd, arg) VALUES ('rebuild', ?)").run(
				FLAT,
			);
		},
		index(db, file) {
			const sql = statementsOf(db);
			const trainedAt = () =>
				(sql("SELECT rows FROM trained").pluck().get() as number | undefined) ??
				0;
			return {
				add(id, { kind, at, device }, vector) {
					sql(
						"INSERT INTO vectors (rowid, embedding, kind, time, device) VALUES (?, ?, ?, ?, ?)",
					).run(BigInt(id), blobOf(vector), kind, BigInt(at), device);
				},
				remove(id) {
					sql("DELETE FROM vectors WHERE rowid = ?").run(BigInt(id));
				},
				scrub() {
					// the exact index keeps a deleted row's vector until it is made again; a trained one does not
					if (!trainedAt())
						sql("INSERT INTO vectors (cmd, arg) VALUES ('rebuild', ?)").run(
							FLAT,
						);
				},
				nearest(vector, k, filter) {
					const { sql: conditions, values } = conditionsOf(filter, {
						device: "device",
						at: "time",
						kind: "kind",
					});
					const where = conditions ? ` WHERE ${conditions}` : "";
					const blob = blobOf(vector);
					let found: { id: number; distance: number }[];
					if (!trainedAt())
						found = sql(
							`SELECT rowid AS id, distance FROM vectors(?, ?)${where}`,
						).all(blob, JSON.stringify({ K: k }), ...values) as typeof found;
					else {
						const probing = (nprobe: number) =>
							sql(
								`SELECT rowid AS id, vec1_cos_distance(embedding, ?) AS distance FROM vectors(?, ?)${where} ORDER BY distance LIMIT ?`,
							).all(
								blob,
								blob,
								JSON.stringify({ K: k * RERANK, nprobe }),
								...values,
								k,
							) as typeof found;
						found = probing(PROBE);
						// a filter may leave the buckets looked at with fewer than asked for: then all are looked at
						if (where && found.length < k) found = probing(ALL_BUCKETS);
					}
					// vec1's cosine distance is 1 minus the cosine
					return found.map(({ id, distance }) => ({
						id,
						score: 1 - distance,
					}));
				},
				improve(vectored, claim) {
					if (
						given.has(file) ||
						vectored < Math.max(trainRows, MIN_TRAIN_ROWS) ||
						vectored < 2 * trainedAt()
					)
						return null;
					return training(file, extension, claim, () => {
						given.add(file);
						console.error("memory index: training a vector index failed");
					});
				},
			};
		},
	};
}

export const vec1Store = ({
	trainRows = TRAIN_ROWS,
	maxOpen,
	extension = VEC1_EXTENSION,
}: {
	trainRows?: number;
	maxOpen?: number;
	extension?: string;
} = {}): StoreKind =>
	perProjectStore(vec1Part(extension, trainRows), { maxOpen });
