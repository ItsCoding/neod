// Trains the vector index of one project's file, in a process of its own: it takes a minute at 100,000 pieces, and the
// index process answers in the meantime. Run by vec1.ts, with the file, the extension, and the number of threads.
//
// Working out the model only reads. Before the file is written to, it says "trained" and waits for "go", so that the
// parent keeps its own writes away. Ended at any point, the file stays as it was.

import { createRequire } from "node:module";
import type BetterSqlite from "better-sqlite3";

const Database = createRequire(import.meta.url)(
	"better-sqlite3",
) as typeof BetterSqlite;

/** Numbers of a vector per piece in the index, and vectors trained on for each bucket. */
const CODE_BYTES = 32;
const PER_BUCKET = 100;

const [file, extension, threads] = process.argv.slice(2) as [
	string,
	string,
	string,
];
// the parent is gone, or wants this to end
process.on("disconnect", () => process.exit(1));

const db = new Database(file, { fileMustExist: true, timeout: 30_000 });
db.loadExtension(extension);
db.pragma("synchronous = NORMAL");
db.pragma("secure_delete = ON");
db.pragma("cache_size = -65536");

const count = () =>
	db.prepare("SELECT count(*) FROM vectors").pluck().get() as number;
const rows = count();
const buckets = Math.max(2, Math.round(Math.sqrt(rows)));
db.prepare("SELECT vec1_config('nthread', ?)").get(Number(threads));
const model = db
	.prepare(
		"SELECT vec1_train(embedding, ?) FROM (SELECT embedding, row_number() OVER () AS n FROM vectors) WHERE n % ? = 0",
	)
	.pluck()
	.get(
		JSON.stringify({
			distance: "cos",
			quantizer: "opq",
			codesize: CODE_BYTES,
			nbucket: buckets,
		}),
		Math.max(1, Math.floor(rows / (PER_BUCKET * buckets))),
	);

process.once("message", () => {
	db.transaction(() => {
		db.prepare("INSERT INTO vectors (cmd, arg) VALUES ('rebuild', ?)").run(
			model,
		);
		db.exec("DELETE FROM trained");
		db.prepare("INSERT INTO trained VALUES (?)").run(count());
	})();
	db.close();
	process.exit(0);
});
process.send?.("trained");
