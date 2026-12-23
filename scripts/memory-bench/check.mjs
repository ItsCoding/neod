// The `check` stage: every native package and program of the later stages starts, without network and under the limits.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import * as lancedb from "@lancedb/lancedb";
import Database from "better-sqlite3";
import * as ort from "onnxruntime-node";
import * as sqliteVec from "sqlite-vec";
import { runStage } from "./lib/stage.mjs";

const versionOf = (name) =>
	JSON.parse(
		readFileSync(
			new URL(`./node_modules/${name}/package.json`, import.meta.url),
			"utf8",
		),
	).version;

const result = await runStage(
	"check",
	process.env.MEMORY_BENCH_DIR,
	async () => {
		const sqlite = new Database(":memory:");
		sqliteVec.load(sqlite);
		const { vec, engine } = sqlite
			.prepare("select vec_version() as vec, sqlite_version() as engine")
			.get();
		sqlite.exec("create virtual table words using fts5(text)");
		sqlite.close();

		const lance = await lancedb.connect(mkdtempSync(join(tmpdir(), "lance-")));
		const table = await lance.createTable("t", [{ id: 1, vector: [1, 0] }]);
		const rows = await table.search([1, 0]).limit(1).toArray();
		if (rows[0]?.id !== 1) throw new Error("lancedb finds nothing");

		if (typeof ort.InferenceSession.create !== "function")
			throw new Error("onnxruntime does not load");
		if (typeof Tokenizer !== "function")
			throw new Error("tokenizers do not load");

		return {
			node: process.version,
			arch: process.arch,
			sqlite: engine,
			sqliteVec: vec,
			qdrant: execFileSync("qdrant", ["--version"], {
				encoding: "utf8",
			}).trim(),
			lancedb: versionOf("@lancedb/lancedb"),
			onnxruntime: versionOf("onnxruntime-node"),
			tokenizers: versionOf("@huggingface/tokenizers"),
		};
	},
);
console.log(result);
process.exit(result.failed ? 1 : 0);
