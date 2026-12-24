// The whole measurement of one engine over 500 made-up pieces, in a data folder shaped as the stages before it leave it.
// Needs the image: `run.sh test-engines`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DIMS, pieces, vectorOf } from "./made-up.mjs";

const BENCH = fileURLToPath(new URL("../bench-engine.mjs", import.meta.url));
const COMPARE = fileURLToPath(new URL("../compare-words.mjs", import.meta.url));
const PROJECTS = {
	main: "kernel-drivers",
	gone: "kernel-core",
	small: "kernel-mm",
	other: "neod",
};

describe("bench-engine.mjs", () => {
	let data;
	before(() => {
		data = mkdtempSync(join(tmpdir(), "bench-data-"));
		mkdirSync(join(data, "results"));
		mkdirSync(join(data, "eval"));
		const rows = pieces().map(({ vector, ...piece }) => ({
			...piece,
			project: PROJECTS[piece.project],
			path: `docs/${piece.id}.md`,
			// Texts of the deleted project long and plain enough to be looked for in the files.
			text:
				piece.project === "gone"
					? `${piece.text} and a line of plain words that only piece number ${piece.id} holds in the whole set`
					: piece.text,
		}));
		writeFileSync(
			join(data, "pieces.jsonl"),
			rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
		);
		writeFileSync(
			join(data, "vectors.f32"),
			Buffer.concat(pieces().map((p) => Buffer.from(p.vector.buffer))),
		);
		writeFileSync(
			join(data, "results/prepare.json"),
			JSON.stringify({
				pieces: 500,
				sha256: "made-up",
				byProject: { "kernel-core": { pieces: 10 } },
			}),
		);
		writeFileSync(
			join(data, "results/vectors.json"),
			JSON.stringify({
				model: "made-up",
				dims: DIMS,
				rows: 500,
				copies: 0,
				file: "vectors.f32",
				queries: "eval/queries-made-up.f32",
			}),
		);
		// Two questions, each with the vector of the piece that answers it.
		writeFileSync(
			join(data, "queries.json"),
			JSON.stringify([
				{ q: "unique100word", expect: ["docs/100.md"] },
				{ q: "unique200word", expect: ["docs/200.md"] },
			]),
		);
		writeFileSync(
			join(data, "eval/queries-made-up.f32"),
			Buffer.concat([100, 200].map((id) => Buffer.from(vectorOf(id).buffer))),
		);
	});
	after(() => rmSync(data, { recursive: true, force: true }));

	const run = (engine, more = {}) => {
		const ran = spawnSync(process.execPath, [BENCH, engine], {
			encoding: "utf8",
			env: {
				...process.env,
				MEMORY_BENCH_DIR: data,
				MEMORY_BENCH_QUERIES: join(data, "queries.json"),
				MEMORY_BENCH_SEARCHES: "12",
				MEMORY_BENCH_WARMUP: "2",
				MEMORY_BENCH_IDLE_SECONDS: "1",
				MEMORY_BENCH_ADDED: "200",
				// More than zvec holds open at once, and no longer than needed.
				MEMORY_BENCH_MANY: "10",
				MEMORY_BENCH_MANY_PIECES: "20",
				MEMORY_BENCH_MANY_SECONDS: "5",
				...more,
			},
		});
		assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
		return JSON.parse(
			readFileSync(join(data, `results/engine-${engine}.json`), "utf8"),
		);
	};

	// The ways to search words that an engine has beside its default.
	const WAYS = {
		lancedb: [],
		qdrant: [],
		"sqlite-vec": ["plain"],
		"sqlite-vec-bit": ["plain"],
		"sqlite-per-project": ["plain", "byRank"],
		"vec1-per-project": ["plain", "byRank"],
		"zvec-per-project": ["byRank"],
	};
	for (const [engine, ways] of Object.entries(WAYS))
		test(`measures ${engine}`, () => {
			const result = run(engine);
			assert.equal(result.failed, undefined);
			assert.equal(result.rows, 500);
			assert.ok(result.load.seconds > 0);
			assert.ok(result.index.seconds > 0);
			assert.ok(result.rebuildSeconds > 0);
			assert.ok(result.startSeconds > 0);
			assert.ok(result.disk.allocated > 0);
			for (const stage of ["load", "index", "search", "idle"])
				assert.ok(result.memory[stage].pss > 1 << 20, stage);
			for (const kind of ["words", "meaning", "both"])
				for (const filter of ["all", "p30", "p1", "p01"]) {
					const times = result.search[kind][filter];
					assert.ok(times.cold > 0, `${kind} ${filter}`);
					assert.ok(times.p50 <= times.p95 && times.p95 <= times.worst);
				}
			for (const filter of ["all", "p30", "p1", "p01"])
				assert.ok(result.found10[filter].searches > 0.5, filter);
			assert.equal(result.found10.all.queries, 1);
			assert.deepEqual(result.answered.words, { found: 2, of: 2 });
			assert.deepEqual(result.answered.meaning, { found: 2, of: 2 });
			assert.deepEqual(result.answered.exact, { found: 2, of: 2 });
			assert.equal(result.whileAdding.added, 200);
			assert.ok(result.whileAdding.meaning.searches > 0);
			assert.equal(result.delete.pieces, 10);
			assert.ok(result.delete.seconds > 0);
			assert.equal(result.delete.markerGone, true);
			assert.equal(result.delete.textsLeft, 0);
			assert.ok(result.delete.textsChecked > 0);
			assert.equal(result.delete.proof.deletedRowsLeft, 0);
			assert.ok(result.disk.files > 0);
			for (const kind of ["words", "meaning", "both"]) {
				assert.ok(result.firstSearch[kind].openMs > 0, kind);
				assert.ok(result.firstSearch[kind].searchMs > 0, kind);
			}
			assert.ok(result.memory.allProjects.pss > 1 << 20);
			assert.deepEqual(Object.keys(result.wordWays ?? {}), ways);
			for (const way of ways) {
				assert.ok(result.wordWays[way].all.p50 > 0, way);
				assert.ok(result.wordWays[way].p01.p50 > 0, way);
				assert.ok(result.wordWays[way].sameAsDefault > 0.3, way);
				assert.equal(result.wordWays[way].answered.of, 2);
				assert.equal(result.wordWays[way].top.length, 12);
			}
			assert.equal(result.top.words.length, 12);
			const many = result.manyProjects;
			assert.equal(many.failed, undefined);
			assert.equal(many.projects, 10);
			assert.equal(many.pieces, 200);
			assert.ok(many.disk.files > 0 && many.disk.allocated > 0);
			// Measured at rest: one database is one file once it is closed.
			if (/^(sqlite|vec1)-per-project$/.test(engine))
				assert.equal(many.disk.files, 10);
			assert.ok(many.firstSearch.openMs > 0 && many.firstSearch.searchMs > 0);
			for (const kind of ["words", "meaning", "both"])
				assert.ok(many.search[kind].p50 > 0, kind);
			assert.ok(many.memory.search.pss > 1 << 20);
			assert.ok(many.memory.idle.pss > 1 << 20);
			assert.ok(many.deleteMs > 0);
			// LanceDB stores text compressed, so its proof is that no file from before is left.
			if (engine === "lancedb") assert.equal(result.delete.filesKept, 0);
		});

	// A limit of 0 minutes is one that is over at once.
	test("notes a step that takes too long and goes on with the next", () => {
		rmSync(join(data, "results/engine-sqlite-per-project.json"), {
			force: true,
		});
		const result = run("sqlite-per-project", {
			MEMORY_BENCH_REBUILD_MINUTES: "0",
			MEMORY_BENCH_ADDING_MINUTES: "0",
			MEMORY_BENCH_MANY_MINUTES: "0",
			// A row of searches ends after this long, but not before the third.
			MEMORY_BENCH_ROW_MINUTES: "0",
		});
		assert.equal(result.failed, undefined);
		assert.deepEqual(result.unfinished, {
			adding: "not finished after 0 minutes",
			rebuild: "not finished after 0 minutes",
			many: "not finished after 0 minutes",
		});
		assert.equal(result.search.meaning.all.searches, 3);
		assert.equal(result.wordWays.plain.all.searches, 3);
		assert.ok(result.found10.all.searches > 0);
		// The steps after an unfinished one ran.
		assert.equal(result.delete.markerGone, true);
		assert.equal(
			result.manyProjects.notFinished,
			"not finished after 0 minutes",
		);
	});

	test("says why nothing came of an engine whose loading takes too long", () => {
		const ran = spawnSync(process.execPath, [BENCH, "vec1-per-project"], {
			encoding: "utf8",
			env: {
				...process.env,
				MEMORY_BENCH_DIR: data,
				MEMORY_BENCH_QUERIES: join(data, "queries.json"),
				MEMORY_BENCH_SEARCHES: "12",
				MEMORY_BENCH_LOAD_MINUTES: "0",
			},
		});
		assert.equal(ran.status, 1);
		const result = JSON.parse(
			readFileSync(join(data, "results/engine-vec1-per-project.json"), "utf8"),
		);
		assert.equal(result.failed, "load: not finished after 0 minutes");
	});

	test("says how much of the common index's words each engine finds", () => {
		const ran = spawnSync(process.execPath, [COMPARE], {
			encoding: "utf8",
			env: { ...process.env, MEMORY_BENCH_DIR: data },
		});
		assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
		const table = JSON.parse(
			readFileSync(join(data, "results/words-agreement.json"), "utf8"),
		);
		const row = (engine, way) =>
			table.rows.find((one) => one.engine === engine && one.way === way);
		assert.equal(table.reference, "sqlite-vec plain");
		assert.equal(row("sqlite-vec", "plain").shared, 1);
		assert.ok(row("sqlite-per-project", "default").shared > 0);
		assert.ok(row("sqlite-per-project", "byRank").shared > 0);
		assert.equal(row("sqlite-vec", "plain").answered.of, 2);
	});

	test("does not measure again what is stored for the same input", () => {
		const first = run("sqlite-vec");
		const second = run("sqlite-vec");
		assert.deepEqual(second, first);
	});

	test("does not use a stored result when its input cannot be read", () => {
		// No queries.json where it looks without the setting.
		const ran = spawnSync(process.execPath, [BENCH, "sqlite-vec"], {
			encoding: "utf8",
			env: {
				...process.env,
				MEMORY_BENCH_DIR: data,
				MEMORY_BENCH_QUERIES: join(data, "none.json"),
			},
		});
		assert.equal(ran.status, 1);
		assert.match(ran.stdout, /none\.json/);
		assert.ok(
			readFileSync(join(data, "results/engine-sqlite-vec.previous.json")),
		);
	});

	test("stores a measurement that cannot run as failed, with the reason", () => {
		writeFileSync(join(data, "vectors.f32"), Buffer.alloc(8));
		const ran = spawnSync(process.execPath, [BENCH, "qdrant"], {
			encoding: "utf8",
			env: {
				...process.env,
				MEMORY_BENCH_DIR: data,
				MEMORY_BENCH_QUERIES: join(data, "queries.json"),
			},
		});
		assert.equal(ran.status, 1);
		const result = JSON.parse(
			readFileSync(join(data, "results/engine-qdrant.json"), "utf8"),
		);
		assert.match(result.failed, /vectors\.f32/);
	});
});
