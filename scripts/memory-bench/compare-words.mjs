// How much of what one common index finds by words each engine finds: node compare-words.mjs
// The reference is the common SQLite index searching every word (sqlite-vec, "plain"). Reads results/engine-*.json,
// prints a table and stores results/words-agreement.json. A result measured with another number of searches is compared
// by the asked questions only, which are the same in every run (`shared` is then null).
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const data = process.env.MEMORY_BENCH_DIR;
if (!data)
	throw new Error("MEMORY_BENCH_DIR is not set; start this through run.sh");
const results = join(data, "results");
const read = (file) => JSON.parse(readFileSync(join(results, file), "utf8"));

const reference = read("engine-sqlite-vec.json");
const wanted = reference.wordWays?.plain?.top;
if (!wanted)
	throw new Error("measure sqlite-vec first: its words are the reference");

const round = (number) => Math.round(number * 1000) / 1000;
/** The share of each list of the reference that `found` has, on average. */
const shared = (found, count) => {
	const shares = wanted
		.slice(0, count)
		.flatMap((ids, i) =>
			ids.length && found[i]
				? [ids.filter((id) => found[i].includes(id)).length / ids.length]
				: [],
		);
	return shares.length
		? round(shares.reduce((a, b) => a + b, 0) / shares.length)
		: null;
};

const rows = [];
for (const file of readdirSync(results).sort()) {
	if (!/^engine-[a-z0-9-]+\.json$/.test(file)) continue;
	const result = read(file);
	if (result.failed || !result.top) continue;
	const same = result.searches === reference.searches;
	const ways = {
		default: { top: result.top.words, answered: result.answered.words },
		...result.wordWays,
	};
	for (const [way, { top, answered }] of Object.entries(ways))
		rows.push({
			engine: result.engine,
			way,
			searches: result.searches,
			shared: same ? shared(top) : null,
			sharedAsked: shared(top, result.askedQueries),
			answered,
			p50: way === "default" ? result.search.words.all.p50 : ways[way].all.p50,
			p95: way === "default" ? result.search.words.all.p95 : ways[way].all.p95,
		});
}

const stored = join(results, "words-agreement.json");
writeFileSync(
	`${stored}.tmp`,
	JSON.stringify({ reference: "sqlite-vec plain", rows }, null, "\t"),
);
renameSync(`${stored}.tmp`, stored);
console.table(
	rows.map(({ answered, ...row }) => ({
		...row,
		answered: `${answered.found}/${answered.of}`,
	})),
);
