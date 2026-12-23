// The `models` stage: quality only. `words` measures the words-only baseline, `<model>` one embedding model: whether it says
// what its reference implementation says, and how well it finds the expected pages of queries.json among 50,000 pieces,
// alone and joined with the word search. Nothing here is a speed result: that is the `speed` stage, on a quiet machine.
import { createHash } from "node:crypto";
import {
	createReadStream,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { loadEmbedder, MODELS } from "./lib/embed.mjs";
import {
	ftsQuery,
	measureGroups,
	missingPaths,
	rankedPaths,
	reciprocalRank,
	selectEval,
} from "./lib/score.mjs";
import { runStage } from "./lib/stage.mjs";
import { embedToFile } from "./lib/vector-file.mjs";

const EVAL_PIECES = 50_000;
export const THREADS = 4;
/**
 * One text at a time: the fastest, or as fast as any batch size tried with these models on this processor, the least
 * memory, and the int8 files (whose value ranges are taken over a whole batch) treat a stored text and a question alike.
 */
export const BATCH = 1;
/** The least cosine to the reference: full precision has to be the same, a quantised file close. */
const NEEDED = { int8: 0.98, full: 0.999 };

const hashOf = (text) => createHash("sha256").update(text).digest("hex");
const here = (name) => new URL(name, import.meta.url);
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const round = (x, digits = 1) => Math.round(x * 10 ** digits) / 10 ** digits;

export const queries = () => json(here("queries.json"));
export const modelDir = (data, model) => join(data, "models", model);
export const evalDir = (data) => join(data, "eval");

/** The 50,000 pieces quality is measured on: `eval.jsonl`, made once from `pieces.jsonl`. */
export async function evalSet(data) {
	const prepared = json(join(data, "results", "prepare.json"));
	const expected = new Set(queries().flatMap((query) => query.expect));
	const fingerprint = hashOf(
		JSON.stringify([prepared.sha256, [...expected].sort(), EVAL_PIECES]),
	);
	const file = join(evalDir(data), "eval.jsonl");
	const note = join(evalDir(data), "eval.json");
	const load = () =>
		readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	try {
		if (json(note).fingerprint === fingerprint)
			return { pieces: load(), fingerprint };
	} catch {}

	const lines = () =>
		createInterface({
			input: createReadStream(join(data, "pieces.jsonl")),
			crlfDelay: Number.POSITIVE_INFINITY,
		});
	const paths = [];
	for await (const line of lines()) paths.push(JSON.parse(line).path);
	const missing = missingPaths(queries(), new Set(paths));
	if (missing.length > 0)
		throw new Error(`expected paths not in the corpus: ${missing.join(", ")}`);
	const chosen = new Set(selectEval(paths, expected, EVAL_PIECES));
	const kept = [];
	let id = 0;
	for await (const line of lines()) if (chosen.has(id++)) kept.push(line);
	mkdirSync(evalDir(data), { recursive: true });
	writeFileSync(`${file}.tmp`, `${kept.join("\n")}\n`);
	renameSync(`${file}.tmp`, file);
	writeFileSync(note, JSON.stringify({ fingerprint }));
	return { pieces: load(), fingerprint };
}

/** A stored result counts only while what it was measured from is the same. */
export const measureOnce = async (name, data, fingerprint, fn) => {
	const path = join(data, "results", `${name}.json`);
	try {
		if (json(path).fingerprint !== fingerprint) rmSync(path);
	} catch {
		rmSync(path, { force: true });
	}
	return runStage(name, data, async () => ({
		...(await fn()),
		fingerprint,
	}));
};

/** For each question the place of its first expected path (1 is first), or 0 when it is not in the first 100. */
const ranksOf = (rankings) =>
	queries().map(
		(query, i) =>
			rankings[i]
				.slice(0, 100)
				.findIndex((path) => query.expect.includes(path)) + 1,
	);

/** What the measured numbers depend on, beside the data. */
const code = () =>
	["embed-models.mjs", "lib/embed.mjs", "lib/score.mjs", "queries.json"]
		.map((name) => readFileSync(here(name), "utf8"))
		.join("");

/** The words-only baseline: the ranked paths for each question, and its best 100 pieces (by place in the eval set). */
async function words(data) {
	const { pieces, fingerprint } = await evalSet(data);
	return measureOnce("words", data, hashOf(fingerprint + code()), async () => {
		const { default: Database } = await import("better-sqlite3");
		const db = new Database(":memory:");
		db.exec("create virtual table words using fts5(text)");
		const insert = db.prepare("insert into words(rowid, text) values (?, ?)");
		db.transaction(() => {
			pieces.forEach((piece, i) => {
				insert.run(i, piece.text);
			});
		})();
		const search = db
			.prepare(
				"select rowid from words where words match ? order by bm25(words) limit 5000",
			)
			.pluck();
		const found = queries().map((query) => {
			const match = ftsQuery(query.q);
			return match ? search.all(match) : [];
		});
		const rankings = found.map((ids) =>
			rankedPaths(ids.map((i) => pieces[i].path)),
		);
		return {
			pieces: pieces.length,
			groups: measureGroups(queries(), rankings),
			ranks: ranksOf(rankings),
			top: found.map((ids) => ids.slice(0, 100)),
		};
	});
}

const cosine = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);

/** Our vectors against the reference implementation's, on the five texts of reference.json. */
async function compareReference(data, model) {
	const reference = json(here("reference.json"));
	const expected = reference.models[model];
	const embedder = await loadEmbedder(model, modelDir(data, model), {
		threads: THREADS,
		batchSize: 5,
	});
	const alone = [];
	let sameTokens = 0;
	for (const [i, { role, text }] of reference.texts.entries()) {
		const [vector] = await embedder.embed([text], role);
		alone.push(round(cosine(vector, expected.vectors[i]), 5));
		const ids = embedder.tokenIds(text, role);
		if (JSON.stringify(ids) === JSON.stringify(expected.tokenIds[i]))
			sameTokens++;
	}
	// The same texts in one batch per role.
	const together = [];
	let selfLeast = 1;
	for (const role of ["query", "passage"]) {
		const indices = reference.texts.flatMap((one, i) =>
			one.role === role ? [i] : [],
		);
		const vectors = await embedder.embed(
			indices.map((i) => reference.texts[i].text),
			role,
		);
		for (const [k, i] of indices.entries()) {
			together[i] = round(cosine(vectors[k], expected.vectors[i]), 5);
			const [single] = await embedder.embed([reference.texts[i].text], role);
			selfLeast = Math.min(selfLeast, cosine(vectors[k], single));
		}
	}
	await embedder.close();
	const least = Math.min(...alone, ...together);
	return {
		alone,
		together,
		least,
		aloneAgainstBatch: round(selfLeast, 5),
		sameTokens: `${sameTokens}/${reference.texts.length}`,
		maxTokens: expected.maxTokens,
	};
}

const rowsOf = (file, dims) => {
	const bytes = readFileSync(file);
	const all = new Float32Array(
		bytes.buffer,
		bytes.byteOffset,
		bytes.length / 4,
	);
	return (i) => all.subarray(i * dims, (i + 1) * dims);
};

async function measureModel(data, model) {
	const { pieces, fingerprint: evalPrint } = await evalSet(data);
	const files = json(here("sources.json")).files.filter((file) =>
		file.dest.startsWith(`models/${model}/`),
	);
	const dir = modelDir(data, model);
	const vectorsPrint = hashOf(
		JSON.stringify([evalPrint, files.map((file) => file.sha256)]) +
			readFileSync(here("lib/embed.mjs"), "utf8"),
	);
	const fingerprint = hashOf(vectorsPrint + code());

	return measureOnce(`model-${model}`, data, fingerprint, async () => {
		const file = files.find((one) => one.dest.endsWith("/model.onnx"));
		const { precision } = file;
		const reference = await compareReference(data, model);
		reference.needed = NEEDED[precision];
		reference.passed = reference.least >= reference.needed;
		console.log(model, "reference", reference);

		const embedder = await loadEmbedder(model, dir, {
			threads: THREADS,
			batchSize: BATCH,
		});
		const vectorFile = join(evalDir(data), `${model}.f32`);
		let windows = 0;
		const embedded = await embedToFile({
			file: vectorFile,
			fingerprint: vectorsPrint,
			rows: pieces.length,
			count: pieces.length,
			dims: embedder.dims,
			textOf: (i) => pieces[i].text,
			embed: (texts) => embedder.embed(texts, "passage"),
			onProgress: ({ done }) => {
				if (++windows % 10 === 0)
					console.log(model, `${done}/${pieces.length} embedded`);
			},
		});
		embedded.finish();

		const asked = [];
		for (const query of queries())
			asked.push((await embedder.embed([query.q], "query"))[0]);
		writeFileSync(
			join(evalDir(data), `queries-${model}.f32`),
			Buffer.concat(asked.map((v) => Buffer.from(v.buffer))),
		);

		const row = rowsOf(vectorFile, embedder.dims);
		const scores = new Float32Array(pieces.length);
		const byMeaning = asked.map((vector) => {
			for (let i = 0; i < pieces.length; i++) {
				const other = row(i);
				let sum = 0;
				for (let d = 0; d < vector.length; d++) sum += vector[d] * other[d];
				scores[i] = sum;
			}
			return Array.from(pieces.keys()).sort((a, b) => scores[b] - scores[a]);
		});
		const pathsOf = (ids) => rankedPaths(ids.map((i) => pieces[i].path));
		const rankings = byMeaning.map(pathsOf);
		const { top } = json(join(data, "results", "words.json"));
		const joined = byMeaning.map((ids, q) =>
			pathsOf(reciprocalRank([ids.slice(0, 100), top[q]], 60)),
		);
		await embedder.close();

		return {
			model,
			precision,
			dims: embedder.dims,
			source: file.url,
			fileBytes: statSync(join(dir, "model.onnx")).size,
			reference,
			pieces: pieces.length,
			groups: measureGroups(queries(), rankings),
			groupsWithWords: measureGroups(queries(), joined),
			ranks: ranksOf(rankings),
			ranksWithWords: ranksOf(joined),
		};
	});
}

async function main() {
	const data = process.env.MEMORY_BENCH_DIR;
	if (!data)
		throw new Error("MEMORY_BENCH_DIR is not set; start this through run.sh");
	const [what] = process.argv.slice(2);
	if (what !== "words" && !(what in MODELS))
		throw new Error("usage: embed-models.mjs words | <model>");
	const result = await (what === "words"
		? words(data)
		: measureModel(data, what));
	const { top, ...shown } = result;
	console.log(shown);
	if (result.failed) process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
