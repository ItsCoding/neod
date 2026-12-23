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

	const run = (engine) => {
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
			},
		});
		assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
		return JSON.parse(
			readFileSync(join(data, `results/engine-${engine}.json`), "utf8"),
		);
	};

	for (const engine of ["lancedb", "qdrant", "sqlite-vec", "sqlite-vec-bit"])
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
			// LanceDB stores text compressed, so its proof is that no file from before is left.
			if (engine === "lancedb") assert.equal(result.delete.filesKept, 0);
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
