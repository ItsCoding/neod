// Checks the search of neod itself against the measurement: the stored pool of pieces and their vectors go into the search
// database neod uses, the 40 questions are asked through neod's code, and it prints in how many an expected file is among
// the first 10, and the mean reciprocal rank. Quality only, nothing is timed.
//
//   pnpm exec tsc -b apps/server && sh install/release/build-vec1.sh apps/server/native
//   node scripts/memory-bench/neod-search.mjs <data folder of the bench> [<stored model>]
//
// It needs the data folder of the bench after `embed-models.mjs` (eval.jsonl, the vectors, the questions' vectors).
// BENCH_DIR names the bench's folder when this file is run from another tree than the bench.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bench = process.env.BENCH_DIR ?? import.meta.dirname;
const { measureGroups, rankedPaths } = await import(
	join(bench, "lib/score.mjs")
);
const app = join(import.meta.dirname, "../../apps/server/dist/memory/index");
const { engine } = await import(join(app, "engine.js"));
const { joinHits } = await import(join(app, "join.js"));
const { detectLanguage } = await import(join(app, "language.js"));
const { wordsForSearch } = await import(join(app, "words.js"));
const { createWorker } = await import(join(app, "worker.js"));
const { loadEmbedder } = await import(join(app, "embed.js"));

const [data, model = "granite-107m"] = process.argv.slice(2);
if (!data) {
	console.error("usage: node neod-search.mjs <data folder> [<model>]");
	process.exit(2);
}
const DIMS = 384;
const HITS = 200;

const queries = JSON.parse(readFileSync(join(bench, "queries.json"), "utf8"));
const pieces = readFileSync(join(data, "eval/eval.jsonl"), "utf8")
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line));
const floats = (file) => {
	const bytes = readFileSync(join(data, "eval", file));
	return new Float32Array(new Uint8Array(bytes).buffer);
};
const stored = floats(`${model}.f32`);
const asked = floats(`queries-${model}.f32`);
const unit = (all, at) => {
	const row = all.slice(at * DIMS, (at + 1) * DIMS);
	const length = Math.hypot(...row) || 1;
	return row.map((value) => value / length);
};
if (stored.length !== pieces.length * DIMS)
	throw new Error("The stored vectors are not those of the pool");
/** The vectors of question i: in its own language, and in the other one. */
const vectorsOf = (i) => [unit(asked, i), unit(asked, queries.length + i)];

// -------------------------------------------------------------------------------------------- the model, against stored

const embedder = await loadEmbedder(join(data, "models", model), {
	threads: 3,
});
let least = 1;
for (let i = 0; i < pieces.length; i += Math.floor(pieces.length / 40)) {
	const [made] = await embedder.embed([pieces[i].text]);
	const kept = unit(stored, i);
	least = Math.min(
		least,
		made.reduce((sum, value, d) => sum + value * kept[d], 0) /
			Math.hypot(...made),
	);
}
await embedder.close();
console.log("least cosine to the stored vectors, 40 pieces:", least.toFixed(5));

// ------------------------------------------------------------------------------------------------------------- filling

const projects = [...new Set(pieces.map((piece) => piece.project))];
const projectOf = (piece) => `p${projects.indexOf(piece.project)}`;
/** A piece is found again by its place in the pool, which is its row number. */
const pathOf = (hit) => pieces[hit.number].path;

const dir = mkdtempSync(join(tmpdir(), "neo-neod-search-"));
const workerOn = () =>
	createWorker({
		dir,
		store: engine,
		embedder: async () => ({
			dims: DIMS,
			embed: async ([text]) => {
				const i = queries.findIndex((q) => q.q === text);
				const j = queries.findIndex((q) => q.other === text);
				return [i >= 0 ? unit(asked, i) : unit(asked, queries.length + j)];
			},
			close: async () => {},
		}),
		clock: Date.now,
	});
let worker = workerOn();
await worker.handle({ op: "wake" });
await worker.close();

const store = await engine.open(join(dir, "1"), DIMS);
for (const project of projects) {
	const places = pieces.flatMap((piece, i) =>
		piece.project === project ? [i] : [],
	);
	for (let from = 0; from < places.length; from += 2000) {
		const some = places.slice(from, from + 2000).map((i) => ({
			session: projectOf(pieces[i]),
			number: i,
			part: 0,
			project: projectOf(pieces[i]),
			device: "d1",
			kind: "message",
			at: pieces[i].time,
			lang: detectLanguage(pieces[i].text),
			text: pieces[i].text,
			meaning: true,
		}));
		await store.add(some);
		await store.setVectors(
			some.map((piece) => ({ ...piece, vector: unit(stored, piece.number) })),
		);
	}
}
await store.settled?.();
console.log(
	`${pieces.length} pieces of ${projects.length} projects in ${engine.name}`,
);

// -------------------------------------------------------------------------------------------------------------- asking

const filter = { projects: null };
const rankings = new Map();
const keep = (name, i, hits) => {
	if (!rankings.has(name)) rankings.set(name, []);
	rankings.get(name)[i] = rankedPaths(hits.map(pathOf));
};
for (const [i, query] of queries.entries()) {
	const vectors = vectorsOf(i);
	const meant = [];
	for (const vector of vectors)
		meant.push(await store.searchMeaning(vector, filter, HITS));
	for (const [languages, texts] of [
		["one question", [query.q]],
		["both languages", [query.q, query.other]],
	]) {
		const lists = meant.slice(0, texts.length);
		for (const balance of [true, false]) {
			const how = `${languages}, balance ${balance ? "on" : "off"}`;
			keep(
				`meaning alone, ${how}`,
				i,
				joinHits(lists, [], { balance, most: HITS }),
			);
			for (const namesOnly of [true, false]) {
				const words = [
					...new Set(
						texts.flatMap((text) => wordsForSearch(text, true, { namesOnly })),
					),
				];
				keep(
					`search, ${how}, ${namesOnly ? "name-like words" : "every word"}`,
					i,
					joinHits(
						lists,
						words.length ? await store.searchWords(words, filter, HITS) : [],
						{ balance, most: HITS },
					),
				);
			}
		}
	}
}
await store.close();

worker = workerOn();
for (const [i, query] of queries.entries())
	for (const [languages, also] of [
		["one question", undefined],
		["both languages", query.other],
	]) {
		const reply = await worker.handle({
			op: "search",
			q: query.q,
			...(also === undefined ? {} : { also }),
			filter,
		});
		if (!reply.ok) throw new Error(`search: ${reply.code}`);
		keep(`as neod does it, ${languages}`, i, reply.hits);
	}
await worker.close();
rmSync(dir, { recursive: true, force: true });

for (const [name, list] of [...rankings].sort(([a], [b]) => (a < b ? -1 : 1))) {
	const groups = measureGroups(queries, list);
	const parts = Object.entries(groups)
		.filter(([group]) => group !== "all")
		.map(([group, { found10, queries: of }]) => `${group} ${found10}/${of}`);
	console.log(
		`${name.padEnd(58)} ${groups.all.found10}/40  MRR ${groups.all.mrr10.toFixed(3)}  ${parts.join("  ")}`,
	);
}
