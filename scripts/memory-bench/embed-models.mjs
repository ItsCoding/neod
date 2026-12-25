// The `models` stage: quality only. `embed-models.mjs <model>` checks that a model says what its reference implementation
// says and leaves its vectors for the eval pieces and the questions; `embed-models.mjs score` then tries the ways of searching
// on the stored vectors and writes results/quality.json. Nothing here is a speed result: that is the `speed` stage, on a quiet
// machine.
import { createHash } from "node:crypto";
import {
	createReadStream,
	existsSync,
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
import { detectLanguage } from "./lib/language.mjs";
import {
	anyOf,
	ftsQuery,
	measureGroups,
	missingPaths,
	rankedPaths,
	rareWords,
	reciprocalRank,
	selectEval,
	takeTurns,
	wordsOf,
} from "./lib/score.mjs";
import { runStage } from "./lib/stage.mjs";
import { embedToFile } from "./lib/vector-file.mjs";

const EVAL_PIECES = 50_000;
/**
 * The pools quality is measured on, each a part of the one before. A model gets the largest it can embed in `MOST_MINUTES`,
 * the smallest when none.
 */
const POOLS = [EVAL_PIECES, 15_000, 4000];
const MOST_MINUTES = 90;
const PROBE_PIECES = 500;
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
/** The pool for a model that embeds `perSecond` pieces. */
export const poolFor = (perSecond) =>
	POOLS.find((size) => size / perSecond / 60 <= MOST_MINUTES) ?? POOLS.at(-1);
/** How many numbers of a model's vectors are stored: the longest cut quality is measured at. */
export const storedDims = (model) =>
	Math.max(...(MODELS[model].cuts ?? [MODELS[model].dims]));
/** The stored vectors of a model's eval pieces. */
export const vectorFile = (data, model, pool) =>
	join(
		evalDir(data),
		pool === EVAL_PIECES ? `${model}.f32` : `${model}.${pool}.f32`,
	);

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

/** The places (in the eval set) of the pieces of a pool: all, or the expected ones and as many others as fit. */
export const poolOf = (pieces, size) =>
	size >= pieces.length
		? pieces.map((_, i) => i)
		: selectEval(
				pieces.map((piece) => piece.path),
				new Set(queries().flatMap((query) => query.expect)),
				size,
			);

const modelFiles = (model) =>
	json(here("sources.json")).files.filter((file) =>
		file.dest.startsWith(`models/${model}/`),
	);

/** What the stored vectors of a model's pieces depend on. */
export const vectorsPrint = (evalPrint, model, pool) => {
	const { native, maxTokens, pooling, prefix } = MODELS[model];
	return hashOf(
		JSON.stringify([
			evalPrint,
			pool,
			modelFiles(model).map((file) => file.sha256),
			[native, storedDims(model), maxTokens, pooling, prefix.passage],
		]),
	);
};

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

/** What the results depend on, beside the data. */
const code = () =>
	[
		"embed-models.mjs",
		"lib/embed.mjs",
		"lib/language.mjs",
		"lib/score.mjs",
		"queries.json",
		"reference.json",
	]
		.map((name) => readFileSync(here(name), "utf8"))
		.join("");

const cosine = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);
const cut = (vector, dims) => {
	const part = Array.from(vector.slice(0, dims));
	const length = Math.hypot(...part);
	return part.map((x) => x / length);
};

/** Our vectors against the reference implementation's, on the five texts of reference.json. */
async function compareReference(data, model) {
	const reference = json(here("reference.json"));
	const expected = reference.models[model];
	const dims = storedDims(model);
	const cuts = MODELS[model].cuts ?? [dims];
	const embedder = await loadEmbedder(model, modelDir(data, model), {
		threads: THREADS,
		batchSize: 5,
		dims,
	});
	/** The least cosine over the lengths the model is used at. */
	const likeness = (vector, i) =>
		Math.min(
			...cuts.map((size) =>
				cosine(cut(vector, size), cut(expected.vectors[i], size)),
			),
		);
	const alone = [];
	let sameTokens = 0;
	for (const [i, { role, text }] of reference.texts.entries()) {
		const [vector] = await embedder.embed([text], role);
		alone.push(round(likeness(vector, i), 5));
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
			together[i] = round(likeness(vectors[k], i), 5);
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

/**
 * Which pool a model is measured on: the one `poolFor` gives for the rate of 500 pieces, taken once. That rate only decides
 * this; it is taken while others may work and is no speed result. A model whose 50,000 are already begun keeps them.
 */
async function choosePool(data, model, pieces, evalPrint) {
	const note = join(evalDir(data), `${model}.pool.json`);
	const full = vectorsPrint(evalPrint, model, EVAL_PIECES);
	try {
		const stored = json(note);
		if (stored.full === full)
			return stored.probe
				? { ...stored, pool: poolFor(stored.probe.perSecond) }
				: stored;
	} catch {}
	const chosen = { full, pool: EVAL_PIECES };
	const begun = (() => {
		try {
			const state = `${vectorFile(data, model, EVAL_PIECES)}.state.json`;
			return json(state).fingerprint === full;
		} catch {
			return false;
		}
	})();
	if (!begun) {
		const embedder = await loadEmbedder(model, modelDir(data, model), {
			threads: THREADS,
			batchSize: BATCH,
		});
		const step = Math.floor(pieces.length / PROBE_PIECES);
		const sample = Array.from(
			{ length: PROBE_PIECES },
			(_, i) => pieces[i * step].text,
		);
		const started = performance.now();
		await embedder.embed(sample, "passage");
		const perSecond = (PROBE_PIECES * 1000) / (performance.now() - started);
		await embedder.close();
		chosen.probe = {
			pieces: PROBE_PIECES,
			perSecond: round(perSecond),
			minutesForAll: Math.round(EVAL_PIECES / perSecond / 60),
		};
		chosen.pool = poolFor(perSecond);
	}
	writeFileSync(note, JSON.stringify(chosen));
	return chosen;
}

/** The vectors a larger pool of this model already holds, by the place of the piece in the eval set. */
function storedVectors(data, model, pool, pieces, evalPrint) {
	const dims = storedDims(model);
	const known = new Map();
	for (const size of POOLS.filter((one) => one > pool)) {
		const file = vectorFile(data, model, size);
		let state;
		try {
			state = json(`${file}.state.json`);
		} catch {
			continue;
		}
		if (state.fingerprint !== vectorsPrint(evalPrint, model, size)) continue;
		const bytes = readFileSync(existsSync(file) ? file : `${file}.partial`);
		const rows = new Float32Array(
			bytes.buffer,
			bytes.byteOffset,
			bytes.length / 4,
		);
		poolOf(pieces, size)
			.slice(0, state.done)
			.forEach((place, row) => {
				known.set(place, rows.subarray(row * dims, (row + 1) * dims));
			});
	}
	return known;
}

async function measureModel(data, model) {
	const { pieces, fingerprint: evalPrint } = await evalSet(data);
	const files = modelFiles(model);
	const { pool, probe } = await choosePool(data, model, pieces, evalPrint);
	console.log(model, "pool", pool, probe ?? "");
	const print = vectorsPrint(evalPrint, model, pool);
	const fingerprint = hashOf(print + code());

	return measureOnce(`model-${model}`, data, fingerprint, async () => {
		const file = files.find((one) => one.dest.endsWith("/model.onnx"));
		const { precision } = file;
		const reference = await compareReference(data, model);
		reference.needed = NEEDED[precision];
		reference.passed = reference.least >= reference.needed;
		console.log(model, "reference", reference);

		const dir = modelDir(data, model);
		const dims = storedDims(model);
		const embedder = await loadEmbedder(model, dir, {
			threads: THREADS,
			batchSize: BATCH,
			dims,
		});
		const places = poolOf(pieces, pool);
		const known = storedVectors(data, model, pool, pieces, evalPrint);
		const reused = places.filter((place) => known.has(place)).length;
		if (reused > 0) console.log(model, `${reused} vectors reused`);
		let windows = 0;
		const embedded = await embedToFile({
			file: vectorFile(data, model, pool),
			fingerprint: print,
			rows: places.length,
			count: places.length,
			dims,
			textOf: (i) => places[i],
			embed: async (window) => {
				const missing = window.filter((place) => !known.has(place));
				const made = await embedder.embed(
					missing.map((place) => pieces[place].text),
					"passage",
				);
				let next = 0;
				return window.map((place) => known.get(place) ?? made[next++]);
			},
			onProgress: ({ done }) => {
				if (++windows % 10 === 0)
					console.log(model, `${done}/${places.length} embedded`);
			},
		});
		embedded.finish();

		// Every question, then every question in the other language.
		const asked = [];
		for (const text of [
			...queries().map((query) => query.q),
			...queries().map((query) => query.other),
		])
			asked.push((await embedder.embed([text], "query"))[0]);
		writeFileSync(
			join(evalDir(data), `queries-${model}.f32`),
			Buffer.concat(asked.map((v) => Buffer.from(v.buffer))),
		);
		await embedder.close();

		return {
			model,
			precision,
			dims,
			source: file.url,
			fileBytes: files
				.filter((one) => /model[^/]*\.onnx/.test(one.dest))
				.reduce((sum, one) => sum + statSync(join(data, one.dest)).size, 0),
			reference,
			pool,
			probe,
			reused,
		};
	});
}

/** For each question the place of its first expected path (1 is first), or 0 when it is not in the first 100. */
const ranksOf = (rankings) =>
	queries().map(
		(query, i) =>
			rankings[i]
				.slice(0, 100)
				.findIndex((path) => query.expect.includes(path)) + 1,
	);
const measured = (rankings) => ({
	groups: measureGroups(queries(), rankings),
	ranks: ranksOf(rankings),
});

/** The rows of a file of vectors, each cut to `size` numbers and of length 1 again. */
const rowsOf = (file, dims, size) => {
	const bytes = readFileSync(file);
	const all = new Float32Array(
		bytes.buffer,
		bytes.byteOffset,
		bytes.length / 4,
	);
	const rows = all.length / dims;
	const out = new Float32Array(rows * size);
	for (let r = 0; r < rows; r++) {
		let sum = 0;
		for (let d = 0; d < size; d++) sum += all[r * dims + d] ** 2;
		const length = Math.sqrt(sum);
		for (let d = 0; d < size; d++)
			out[r * size + d] = all[r * dims + d] / length;
	}
	return (i) => out.subarray(i * size, (i + 1) * size);
};

/** How the words of the pool are searched, and how often a word is in it. */
async function wordSearch(pieces, places) {
	const { default: Database } = await import("better-sqlite3");
	const db = new Database(":memory:");
	db.exec("create virtual table words using fts5(text)");
	const insert = db.prepare("insert into words(rowid, text) values (?, ?)");
	db.transaction(() => {
		for (const i of places) insert.run(i, pieces[i].text);
	})();
	const search = db
		.prepare(
			"select rowid from words where words match ? order by bm25(words) limit 5000",
		)
		.pluck();
	const count = db
		.prepare("select count(*) from words where words match ?")
		.pluck();
	return {
		search: (match) => (match ? search.all(match) : []),
		countOf: (word) => count.get(anyOf([word])),
	};
}

/**
 * The ways of searching on one pool. `words` is the word search over it, `of(i)` the vector of the piece at place `i`,
 * `asked(q)` and `askedOther(q)` the vectors of question `q` in its two languages.
 */
function ways({ pieces, places, languages, words, of, asked, askedOther }) {
	const pathsOf = (ids) => rankedPaths(ids.map((i) => pieces[i].path));
	const byScore = (vector) => {
		const scores = new Float32Array(pieces.length);
		for (const i of places) {
			const other = of(i);
			let sum = 0;
			for (let d = 0; d < vector.length; d++) sum += vector[d] * other[d];
			scores[i] = sum;
		}
		const ids = [...places].sort((a, b) => scores[b] - scores[a]);
		return {
			ids,
			balanced: takeTurns(
				ids.map((i) => ({
					path: pieces[i].path,
					score: scores[i],
					lang: languages[i],
				})),
			),
		};
	};
	const lists = {
		plain: [],
		allWords: [],
		balanced: [],
		balancedRare: [],
		bothLanguages: [],
		bothBalanced: [],
	};
	let withRare = 0;
	queries().forEach((query, q) => {
		const own = byScore(asked(q));
		const other = byScore(askedOther(q));
		const plain = pathsOf(own.ids);
		lists.plain.push(plain);
		lists.balanced.push(own.balanced);
		// As a first try did it: all words, the two rankings with equal say.
		lists.allWords.push(
			pathsOf(
				reciprocalRank(
					[
						own.ids.slice(0, 100),
						words.search(ftsQuery(query.q)).slice(0, 100),
					],
					60,
				),
			),
		);
		// Only words that can name something, with half the say.
		const rare = rareWords(wordsOf(query.q), words.countOf, places.length);
		if (rare.length > 0) withRare++;
		lists.balancedRare.push(
			rare.length === 0
				? own.balanced
				: reciprocalRank(
						[own.balanced, pathsOf(words.search(anyOf(rare))).slice(0, 100)],
						60,
						[1, 0.5],
					),
		);
		lists.bothLanguages.push(
			reciprocalRank(
				[plain.slice(0, 100), pathsOf(other.ids).slice(0, 100)],
				60,
			),
		);
		lists.bothBalanced.push(reciprocalRank([own.balanced, other.balanced], 60));
	});
	return {
		questionsWithRareWords: withRare,
		ways: Object.fromEntries(
			Object.entries(lists).map(([name, list]) => [name, measured(list)]),
		),
	};
}

/** How often the language told from the text differs from the corpus label (which is one per file type). */
function languageCheck(pieces, languages) {
	const table = {};
	let wrong = 0;
	let unclear = 0;
	pieces.forEach((piece, i) => {
		table[piece.kind] ??= { de: 0, en: 0, code: 0, unclear: 0 };
		table[piece.kind][languages[i]]++;
		if (languages[i] === "unclear") unclear++;
		else if (languages[i] !== piece.kind) wrong++;
	});
	return {
		byLabel: table,
		wrongPercent: round((wrong * 100) / pieces.length),
		unclearPercent: round((unclear * 100) / pieces.length),
	};
}

async function score(data) {
	const { pieces, fingerprint } = await evalSet(data);
	const models = Object.keys(MODELS).flatMap((model) => {
		try {
			const result = json(join(data, "results", `model-${model}.json`));
			return result.failed ? [] : [result];
		} catch {
			return [];
		}
	});
	const print = hashOf(
		JSON.stringify([fingerprint, models.map((one) => one.fingerprint)]) +
			code(),
	);
	return measureOnce("quality", data, print, async () => {
		const languages = pieces.map((piece) => detectLanguage(piece.text));
		const sizes = POOLS.filter(
			(size) => size === EVAL_PIECES || models.some((one) => one.pool <= size),
		);
		const pools = {};
		for (const size of sizes) {
			const places = poolOf(pieces, size);
			const words = await wordSearch(pieces, places);
			const found = queries().map((query) => words.search(ftsQuery(query.q)));
			const pool = {
				pieces: places.length,
				words: measured(
					found.map((ids) => rankedPaths(ids.map((i) => pieces[i].path))),
				),
				models: {},
			};
			for (const one of models) {
				// Vectors of all 50,000 hold every smaller pool; those of a smaller one hold only that.
				if (one.pool < size) continue;
				const held = poolOf(pieces, one.pool);
				const rowAt = new Map(held.map((place, row) => [place, row]));
				for (const length of MODELS[one.model].cuts ?? [one.dims]) {
					const row = rowsOf(
						vectorFile(data, one.model, one.pool),
						one.dims,
						length,
					);
					const question = rowsOf(
						join(evalDir(data), `queries-${one.model}.f32`),
						one.dims,
						length,
					);
					const name = MODELS[one.model].cuts
						? `${one.model}@${length}`
						: one.model;
					pool.models[name] = {
						referencePassed: one.reference.passed,
						...ways({
							pieces,
							places,
							languages,
							words,
							of: (i) => row(rowAt.get(i)),
							asked: (q) => question(q),
							askedOther: (q) => question(queries().length + q),
						}),
					};
					console.log(size, name, "scored");
				}
			}
			pools[size] = pool;
		}
		return { language: languageCheck(pieces, languages), pools };
	});
}

async function main() {
	const data = process.env.MEMORY_BENCH_DIR;
	if (!data)
		throw new Error("MEMORY_BENCH_DIR is not set; start this through run.sh");
	const [what] = process.argv.slice(2);
	if (what !== "score" && !(what in MODELS))
		throw new Error("usage: embed-models.mjs <model> | score");
	const result = await (what === "score"
		? score(data)
		: measureModel(data, what));
	const { pools, ...shown } = result;
	console.log(shown);
	for (const [size, pool] of Object.entries(pools ?? {}))
		for (const [name, model] of Object.entries(pool.models))
			console.log(
				size,
				name,
				Object.fromEntries(
					Object.entries(model.ways).map(([way, { groups }]) => [
						way,
						groups.all.found10,
					]),
				),
			);
	if (result.failed) process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
