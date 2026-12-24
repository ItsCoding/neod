import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	createReadStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import { poolFor } from "../../scripts/memory-bench/embed-models.mjs";
import { chunkText } from "../../scripts/memory-bench/lib/chunk.mjs";
import {
	createEmbedder,
	loadEmbedder,
	MODELS,
} from "../../scripts/memory-bench/lib/embed.mjs";
import { fetchPinned } from "../../scripts/memory-bench/lib/fetch.mjs";
import { detectLanguage } from "../../scripts/memory-bench/lib/language.mjs";
import {
	ftsQuery,
	hashOrder,
	measureGroups,
	missingPaths,
	rankedPaths,
	rareWords,
	reciprocalRank,
	selectEval,
	takeTurns,
} from "../../scripts/memory-bench/lib/score.mjs";
import {
	cpuTicks,
	outsideCpus,
	realNew,
	speedSample,
	summarise,
	vectorModel,
} from "../../scripts/memory-bench/lib/speed.mjs";
import { runStage } from "../../scripts/memory-bench/lib/stage.mjs";
import {
	cutRows,
	embedToFile,
	movedCopy,
	openPieces,
} from "../../scripts/memory-bench/lib/vector-file.mjs";
import { buildPieces } from "../../scripts/memory-bench/prepare.mjs";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "memory-bench-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const put = (path: string, text: string | Buffer) => {
	mkdirSync(dirname(join(dir, path)), { recursive: true });
	writeFileSync(join(dir, path), text);
};

// Lines that occur once each, so that a piece has one place in the input.
const numbered = (lines: number, tag = "line") =>
	Array.from(
		{ length: lines },
		(_, i) => `${tag} ${String(i).padStart(6, "0")} of the text`,
	).join("\n");

/** Where the pieces lie in the input; fails when a character between two pieces is left out. */
const covered = (text: string, pieces: string[]) => {
	let start = -1;
	let end = 0;
	for (const piece of pieces) {
		start = text.indexOf(piece, start + 1);
		expect(start).toBeGreaterThanOrEqual(0);
		expect(start).toBeLessThanOrEqual(end);
		end = Math.max(end, start + piece.length);
	}
	return end;
};

describe("chunkText", () => {
	test("keeps every character at least once and respects max", () => {
		// One line of 4000 characters with no place to cut, between ordinary lines.
		const solid = Array.from({ length: 1000 }, (_, i) =>
			i.toString(36).padStart(4, "~"),
		).join("");
		const text = `# Title\n\n${numbered(200)}\n\n${solid}\n${numbered(50, "tail")}`;
		const pieces = chunkText(text);
		expect(pieces.length).toBeGreaterThan(5);
		for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(1200);
		expect(covered(text, pieces)).toBe(text.length);
	});
	test("leaves no gap between two pieces", () => {
		const text = `${numbered(100, "a")}\n\n${numbered(100, "b")}\n## Part\n${numbered(100, "c")}`;
		for (const opts of [{}, { max: 100, overlap: 20 }, { max: 57, overlap: 0 }])
			expect(covered(text, chunkText(text, opts))).toBe(text.length);
	});
	test("overlaps two pieces of one section", () => {
		const [first, second] = chunkText(numbered(200)) as [string, string];
		expect(first).toContain(second.slice(0, 60));
	});
	test("starts a new piece at a heading", () => {
		const text = `## A\n${numbered(30, "a")}\n## B\n${numbered(30, "b")}`;
		const pieces = chunkText(text);
		expect(pieces[1]?.startsWith("## B\n")).toBe(true);
	});
	test("prefers a blank line to a plain line end", () => {
		const text = `${numbered(30, "a")}\n\n${numbered(30, "b")}`;
		expect(chunkText(text)[0]?.endsWith("\n\n")).toBe(true);
	});
	test("keeps an emoji whole", () => {
		for (const text of ["😀".repeat(500), `a${"😀".repeat(500)}`]) {
			const pieces = chunkText(text, { max: 101, overlap: 15 });
			for (const piece of pieces) {
				expect(piece.isWellFormed()).toBe(true);
				expect(piece.length).toBeLessThanOrEqual(101);
			}
			expect(pieces.at(-1)?.endsWith("😀")).toBe(true);
		}
	});
	test("has no empty pieces", () => {
		expect(chunkText("")).toEqual([]);
		expect(chunkText("short")).toEqual(["short"]);
		for (const piece of chunkText("\n".repeat(5000)))
			expect(piece.length).toBeGreaterThan(0);
	});
});

describe("runStage", () => {
	const stored = (name: string) =>
		JSON.parse(readFileSync(join(dir, "results", `${name}.json`), "utf8"));

	test("writes the result and reuses it", async () => {
		let runs = 0;
		const fn = async () => ({ runs: ++runs });
		expect(await runStage("a", dir, fn)).toEqual({ runs: 1 });
		expect(await runStage("a", dir, fn)).toEqual({ runs: 1 });
		expect(stored("a")).toEqual({ runs: 1 });
		expect(readdirSync(join(dir, "results"))).toEqual(["a.json"]);
	});
	test("stores a failure and measures it again", async () => {
		const failed = await runStage("a", dir, async () => {
			throw new Error("boom");
		});
		expect(failed).toEqual({ failed: "boom" });
		expect(stored("a")).toEqual({ failed: "boom" });
		expect(await runStage("a", dir, async () => ({ ok: true }))).toEqual({
			ok: true,
		});
		expect(stored("a")).toEqual({ ok: true });
	});
	test("does not take a leftover or half-written file as finished", async () => {
		put("results/a.json.tmp-1", '{"ok":"left over"}');
		put("results/b.json", '{"ok":');
		for (const name of ["a", "b"])
			expect(await runStage(name, dir, async () => ({ ok: true }))).toEqual({
				ok: true,
			});
	});
});

describe("fetchPinned", () => {
	const body = "model bytes";
	const sha = createHash("sha256").update(body).digest("hex");
	let server: Server;
	let url: string;
	let requests = 0;
	beforeAll(async () => {
		server = createServer((req, res) => {
			requests++;
			if (req.url === "/missing") res.statusCode = 404;
			res.end(body);
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	afterAll(() => {
		server.close();
	});

	test("downloads once", async () => {
		const dest = join(dir, "models", "model.bin");
		await fetchPinned(`${url}/model.bin`, sha, dest);
		const after = requests;
		await fetchPinned(`${url}/model.bin`, sha, dest);
		expect(requests).toBe(after);
		expect(readFileSync(dest, "utf8")).toBe(body);
	});
	test("refuses a wrong checksum and leaves no file", async () => {
		const dest = join(dir, "model.bin");
		await expect(
			fetchPinned(`${url}/model.bin`, "0".repeat(64), dest),
		).rejects.toThrow("checksum mismatch: model.bin");
		expect(readdirSync(dir)).toEqual([]);
	});
	test("removes a stored file that no longer matches", async () => {
		put("model.bin", "changed");
		await expect(
			fetchPinned(`${url}/model.bin`, "0".repeat(64), join(dir, "model.bin")),
		).rejects.toThrow("checksum mismatch: model.bin");
		expect(existsSync(join(dir, "model.bin"))).toBe(false);
	});
	test("fails on an HTTP error", async () => {
		await expect(
			fetchPinned(`${url}/missing`, sha, join(dir, "model.bin")),
		).rejects.toThrow("404");
		expect(readdirSync(dir)).toEqual([]);
	});
});

describe("buildPieces", () => {
	const config = {
		total: 60,
		time: { from: "2024-12-01T00:00:00Z", to: "2026-12-01T00:00:00Z" },
		projects: [
			{ name: "own", source: "one", paths: ["own"], lang: "en", all: true },
			{ name: "de", source: "one", paths: ["de"], lang: "de", count: 20 },
			{ name: "small", source: "one", paths: ["small"], lang: "en", count: 3 },
			{ name: "code", source: "one", paths: ["code"], lang: "en" },
		],
	};
	const corpus = () => {
		for (let i = 0; i < 3; i++) {
			put(`src/one/own/${i}.md`, numbered(100, `own${i}`));
			put(`src/one/de/${i}.md`, numbered(600, `de${i}`));
			put(`src/one/small/${i}.ts`, numbered(200, `small${i}`));
			put(`src/one/code/${i}.c`, numbered(900, `code${i}`));
		}
		put("src/one/code/copy.c", numbered(900, "code0"));
		put("src/one/code/binary.c", Buffer.from([0, 1, 2, 3]));
		put("src/one/code/big.c", "big\n".repeat(300_000));
		put("src/one/code/x.gen.ts", "export const generated = 1;");
		put("src/one/code/x.min.js", "var a=1;");
		put("src/one/code/packed.js", "a;".repeat(5000));
		put("src/one/code/package-lock.json", "{}");
		put("src/one/code/picture.png", "not really");
	};
	const build = (name: string) =>
		buildPieces(config, join(dir, "src"), join(dir, name));
	const read = (name: string) =>
		readFileSync(join(dir, name), "utf8")
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));

	test("writes exactly the total, the same every time, with the wanted shares", async () => {
		corpus();
		const stats = await build("a.jsonl");
		await build("b.jsonl");
		expect(readFileSync(join(dir, "a.jsonl"), "utf8")).toBe(
			readFileSync(join(dir, "b.jsonl"), "utf8"),
		);
		const pieces = read("a.jsonl");
		expect(pieces.map((p) => p.id)).toEqual([...Array(60).keys()]);
		const of = (project: string) => pieces.filter((p) => p.project === project);
		expect(of("own").length).toBe(stats.byProject.own.available);
		expect(of("de").length).toBe(20);
		expect(of("small").length).toBe(3);
		expect(stats.pieces).toBe(60);
		expect(stats.byKind).toEqual({
			de: of("de").length,
			en: of("own").length,
			code: of("small").length + of("code").length,
		});
		expect(stats.duplicates).toBeGreaterThan(0);
		expect(new Set(pieces.map((p) => p.text)).size).toBe(60);
		const from = Date.parse(config.time.from);
		const to = Date.parse(config.time.to);
		for (const piece of pieces) {
			expect(Object.keys(piece)).toEqual([
				"id",
				"project",
				"kind",
				"path",
				"time",
				"text",
			]);
			expect(piece.time).toBeGreaterThanOrEqual(from);
			expect(piece.time).toBeLessThan(to);
			expect(piece.path).not.toMatch(/binary|big|gen|min|packed|lock|png/);
		}
	});
	test("writes one piece per line, also for text with Unicode line separators", async () => {
		put("src/one/own/a.md", "before\u2028between\u2029after");
		await buildPieces(
			{ ...config, total: 1, projects: [config.projects[0]] },
			join(dir, "src"),
			join(dir, "a.jsonl"),
		);
		// What readline and other line readers break a line at.
		const lines = readFileSync(join(dir, "a.jsonl"), "utf8")
			.trimEnd()
			.split(/[\n\r\u2028\u2029]/);
		expect(lines.length).toBe(1);
		expect(JSON.parse(lines[0] ?? "").text).toBe(
			"before\u2028between\u2029after",
		);
	});
	test("fails when a language gets fewer pieces than it needs", async () => {
		corpus();
		await expect(
			buildPieces(
				{ ...config, min: { de: 21 } },
				join(dir, "src"),
				join(dir, "c.jsonl"),
			),
		).rejects.toThrow(/at least 21/);
		expect(readdirSync(dir).filter((name) => name.startsWith("c."))).toEqual(
			[],
		);
	});
	test("says how many are missing when the sources are too small", async () => {
		corpus();
		await expect(
			buildPieces(
				{ ...config, total: 100_000 },
				join(dir, "src"),
				join(dir, "c.jsonl"),
			),
		).rejects.toThrow(/too small/);
		expect(existsSync(join(dir, "c.jsonl"))).toBe(false);
	});
});

describe("run.sh", () => {
	const script = fileURLToPath(
		new URL("../../scripts/memory-bench/run.sh", import.meta.url),
	);
	// A docker that only writes down what it was asked and answers `inspect` as told.
	const run = (stage: string, env: Record<string, string> = {}) => {
		put(
			"bin/docker",
			`#!/bin/sh
echo "$*" >>"${dir}/docker.log"
case "$1" in
inspect) echo "\${FAKE_OOM:-false}" ;;
ps) echo "\${FAKE_PS:-}" ;;
run) case "$*" in *"--network none"*) exit "\${FAKE_EXIT:-0}" ;; esac ;;
esac
`,
		);
		chmodSync(join(dir, "bin/docker"), 0o755);
		return spawnSync("sh", [script, stage], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${join(dir, "bin")}:${process.env.PATH}`,
				MEMORY_BENCH_DIR: join(dir, "data"),
				MEMORY_BENCH_SAMPLE_SECONDS: "0",
				MEMORY_BENCH_MAX_BUSY: "1000",
				MEMORY_BENCH_VECTOR_MODEL: "",
				MEMORY_BENCH_MODELS: "",
				MEMORY_BENCH_SPEED_MODELS: "",
				MEMORY_BENCH_VECTOR_HOURS: "",
				...env,
			},
		});
	};
	const calls = () =>
		readFileSync(join(dir, "docker.log"), "utf8").trim().split("\n");

	test("is valid sh", () => {
		execFileSync("sh", ["-n", script]);
	});
	test("refuses an unknown stage", () => {
		const result = run("nothing");
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("unknown stage: nothing");
		expect(existsSync(join(dir, "docker.log"))).toBe(false);
	});
	test("refuses a data folder inside the repository", () => {
		const result = run("check", {
			MEMORY_BENCH_DIR: join(dirname(script), "data"),
		});
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("repository");
		expect(existsSync(join(dirname(script), "data"))).toBe(false);
	});
	test("gives only prepare the network", () => {
		expect(run("prepare").status).toBe(0);
		const line = calls().find((call) => call.startsWith("run "));
		expect(line).toContain("node prepare.mjs");
		expect(line).not.toContain("--network");
	});
	test("measures with the limits and without network", () => {
		expect(run("check").status).toBe(0);
		const line = calls().find((call) => call.startsWith("run "));
		expect(line).toContain(
			"--cpus 4 --cpuset-cpus 0-3 --memory 8g --memory-swap 8g --network none",
		);
	});
	test("writes down that a measurement ran out of memory", () => {
		const result = run("check", { FAKE_OOM: "true", FAKE_EXIT: "137" });
		expect(result.status).toBe(0);
		expect(
			JSON.parse(readFileSync(join(dir, "data/results/check.json"), "utf8")),
		).toEqual({ failed: "ran out of memory" });
	});
	test("stops when a measurement fails otherwise", () => {
		expect(run("check", { FAKE_EXIT: "1" }).status).toBe(1);
	});
	test("measures one model per container, then the ways of searching", () => {
		expect(run("models").status).toBe(0);
		const measured = calls().filter((call) => call.startsWith("run "));
		expect(measured.map((call) => call.split("embed-models.mjs ")[1])).toEqual([
			"e5-small",
			"granite-107m",
			"arctic-m-v2",
			"bekko-a25m",
			"gemma-2",
			"score",
		]);
		for (const call of measured) expect(call).toContain("--network none");
	});
	test("measures only the models named, when some are", () => {
		expect(run("models", { MEMORY_BENCH_MODELS: "granite-107m" }).status).toBe(
			0,
		);
		const measured = calls().filter((call) => call.startsWith("run "));
		expect(measured.map((call) => call.split("embed-models.mjs ")[1])).toEqual([
			"granite-107m",
			"score",
		]);
	});
	test("makes the vectors under the limits, of the model named", () => {
		expect(
			run("vectors", { MEMORY_BENCH_VECTOR_MODEL: "e5-small" }).status,
		).toBe(0);
		const line = calls().find((call) => call.startsWith("run "));
		expect(line).toContain("--network none");
		expect(line).toMatch(/node vectors\.mjs e5-small$/);
	});
	test("tells the vectors how many hours they may embed, 5 unless said", () => {
		for (const [env, hours] of [
			[{}, "5"],
			[{ MEMORY_BENCH_VECTOR_HOURS: "1.5" }, "1.5"],
		] as const) {
			rmSync(join(dir, "docker.log"), { force: true });
			expect(run("vectors", env).status).toBe(0);
			const line = calls().find((call) => call.startsWith("run "));
			expect(line).toContain(`-e MEMORY_BENCH_VECTOR_HOURS=${hours} `);
		}
	});
	test("measures the speed of only the models named, when some are", () => {
		expect(
			run("speed", { MEMORY_BENCH_SPEED_MODELS: "e5-small granite-107m" })
				.status,
		).toBe(0);
		const measured = calls()
			.filter((call) => call.startsWith("run "))
			.map((call) => call.split("speed.mjs ")[1] ?? "");
		expect(measured.map((args) => args.split(" ").slice(0, 2))).toEqual([
			...[1, 2, 3].flatMap((turn) => [
				["e5-small", `${turn}`],
				["granite-107m", `${turn}`],
			]),
			["summary"],
		]);
	});
	test("measures speed in three rounds, the models one after another", () => {
		put("data/results/speed-old.json", "{}");
		expect(run("speed").status).toBe(0);
		const measured = calls()
			.filter((call) => call.startsWith("run "))
			.map((call) => call.split("speed.mjs ")[1] ?? "");
		const models = [
			"e5-small",
			"granite-107m",
			"arctic-m-v2",
			"bekko-a25m",
			"gemma-2",
		];
		expect(measured.map((args) => args.split(" ").slice(0, 2))).toEqual([
			...[1, 2, 3].flatMap((turn) => models.map((model) => [model, `${turn}`])),
			["summary"],
		]);
		// The load from outside goes with each measurement.
		expect(measured[0]).toContain('"busyCpus":');
		expect(measured[0]).toContain('"loadavg":[');
		expect(existsSync(join(dir, "data/results/speed-old.json"))).toBe(false);
	});
	test("measures no speed while something else is busy", () => {
		put("data/results/speed.json", "{}");
		for (const env of [
			{ MEMORY_BENCH_MAX_BUSY: "-1" },
			{ FAKE_PS: "neod-memory-bench-engines-rehearsal" },
		]) {
			const result = run("speed", env);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("not quiet");
		}
		expect(calls().some((call) => call.startsWith("run "))).toBe(false);
		// An earlier result stays until a new run begins.
		expect(existsSync(join(dir, "data/results/speed.json"))).toBe(true);
	});
});

type Query = {
	q: string;
	other: string;
	lang: "de" | "en";
	target: "de" | "en" | "code";
	expect: string[];
};
const queries: Query[] = JSON.parse(
	readFileSync(
		new URL("../../scripts/memory-bench/queries.json", import.meta.url),
		"utf8",
	),
);
const groupOf = (query: Query) => `${query.lang}-${query.target}`;
const neodPath = (path: string) => /^(docs|apps|packages|install)\//.test(path);
const piecesFile = join(
	process.env.MEMORY_BENCH_DIR ??
		join(process.env.HOME ?? "", ".cache/neod-memory-bench"),
	"pieces.jsonl",
);

describe("queries.json", () => {
	test("holds the five groups, each question once", () => {
		const count: Record<string, number> = {};
		for (const query of queries)
			count[groupOf(query)] = (count[groupOf(query)] ?? 0) + 1;
		expect(count).toEqual({
			"de-de": 10,
			"de-en": 10,
			"en-en": 10,
			"de-code": 5,
			"en-code": 5,
		});
		expect(new Set(queries.map((query) => query.q)).size).toBe(40);
		// Each also in the other language, for the search in both.
		expect(
			new Set(queries.map((query) => query.other).filter(Boolean)).size,
		).toBe(40);
		for (const query of queries) expect(query.expect.length).toBeGreaterThan(0);
	});
	test("asks German pages of MDN or Wikipedia, and neod for the rest", () => {
		const german = queries.filter((query) => groupOf(query) === "de-de");
		const external = german.filter((query) =>
			query.expect.some(
				(path) => path.startsWith("files/de/") || !path.includes("/"),
			),
		);
		expect(external.length).toBeGreaterThanOrEqual(8);
		for (const query of queries.filter((one) => one.target !== "de"))
			for (const path of query.expect) expect(neodPath(path)).toBe(true);
		for (const query of queries.filter((one) => one.target === "en"))
			for (const path of query.expect) expect(path).toMatch(/^docs\/.*\.md$/);
	});
	// The corpus is not in the repository: without a `prepare` on this machine there is nothing to check against, and the
	// `models` stage checks the same before it measures.
	test.skipIf(!existsSync(piecesFile))(
		"expects only paths that are in the corpus",
		async () => {
			const paths = new Set<string>();
			for await (const line of createInterface({
				input: createReadStream(piecesFile),
				crlfDelay: Number.POSITIVE_INFINITY,
			}))
				paths.add(JSON.parse(line).path);
			expect(missingPaths(queries, paths)).toEqual([]);
		},
		120_000,
	);
});

// A tokenizer that gives each character its code, between a start (101) and an end (102) token, and a session whose hidden
// state depends only on the token and its place. At padded places it gives nonsense, as a real model may.
const fake = (spec: Record<string, unknown>) => {
	const seen: string[] = [];
	const lengths: number[] = [];
	const embedder = createEmbedder(
		{
			dims: 3,
			native: 3,
			maxTokens: 512,
			pooling: "mean",
			prefix: { query: "", passage: "" },
			...spec,
		},
		{
			padId: 1,
			tokenize: (text: string) => {
				seen.push(text);
				return [101, ...[...text].map((c) => c.charCodeAt(0)), 102];
			},
			run: async (ids: number[][], mask: number[][]) => {
				const hidden = Number(spec.native ?? 3);
				const length = ids[0]?.length ?? 0;
				lengths.push(length);
				const data = new Float32Array(ids.length * length * hidden);
				ids.forEach((row, r) => {
					row.forEach((id, t) => {
						for (let h = 0; h < hidden; h++)
							data[(r * length + t) * hidden + h] = mask[r]?.[t]
								? ((id * (h + 3)) % 17) + t + h
								: 999;
					});
				});
				return { data, hidden };
			},
		},
	);
	return { embedder, seen, lengths };
};
const lengthOf = (vector: Float32Array) => Math.hypot(...vector);
const close = (a: Float32Array, b: ArrayLike<number>) => {
	expect(a.length).toBe(b.length);
	a.forEach((x, i) => {
		expect(x).toBeCloseTo(b[i] ?? 0, 5);
	});
};
const unit = (values: number[]) => values.map((x) => x / Math.hypot(...values));

describe("embed", () => {
	const texts = ["ab", "a much longer text than the others", "xyz"];
	for (const pooling of ["mean", "cls"])
		test(`${pooling}: unit length, the same alone and in a batch`, async () => {
			const { embedder } = fake({ pooling });
			const batch = await embedder.embed(texts, "passage");
			expect(batch.length).toBe(3);
			for (const [i, text] of texts.entries()) {
				expect(lengthOf(batch[i] as Float32Array)).toBeCloseTo(1, 5);
				const [alone] = await embedder.embed([text], "passage");
				close(batch[i] as Float32Array, alone as Float32Array);
			}
		});
	test("takes the mean of the real tokens, or the first one", async () => {
		const state = (id: number, t: number) =>
			[0, 1, 2].map((h) => ((id * (h + 3)) % 17) + t + h);
		const tokens = [101, 97, 102].map((id, t) => state(id, t));
		const mean = [0, 1, 2].map(
			(h) => tokens.reduce((sum, row) => sum + (row[h] ?? 0), 0) / 3,
		);
		const [averaged] = await fake({}).embedder.embed(["a"], "passage");
		close(averaged as Float32Array, unit(mean));
		const [first] = await fake({ pooling: "cls" }).embedder.embed(
			["a"],
			"passage",
		);
		close(first as Float32Array, unit(state(101, 0)));
	});
	test("puts the model's prefix before each text", async () => {
		const { embedder, seen } = fake({
			prefix: { query: "query: ", passage: "passage: " },
		});
		await embedder.embed(["a"], "query");
		await embedder.embed(["b"], "passage");
		expect(seen).toEqual(["query: a", "passage: b"]);
		await expect(embedder.embed(["a"], "title" as "query")).rejects.toThrow(
			/role/,
		);
	});
	test("cuts to the wanted numbers and normalises again", async () => {
		const [full] = await fake({ native: 5, dims: 5 }).embedder.embed(
			["ab"],
			"passage",
		);
		const [cut] = await fake({ native: 5, dims: 3 }).embedder.embed(
			["ab"],
			"passage",
		);
		close(cut as Float32Array, unit([...(full as Float32Array).slice(0, 3)]));
	});
	test("cuts a long text at the maximum and keeps the end token", async () => {
		const long = fake({ maxTokens: 6, pooling: "cls" });
		await long.embedder.embed(["abcdefghij"], "passage");
		expect(long.lengths).toEqual([6]);
		const [cut] = await fake({ maxTokens: 6 }).embedder.embed(
			["abcdefghij"],
			"passage",
		);
		const [same] = await fake({}).embedder.embed(["abcd"], "passage");
		close(cut as Float32Array, same as Float32Array);
	});
	test("takes the text's vector from the model when it gives one", async () => {
		const embedder = createEmbedder(
			{
				dims: 2,
				native: 3,
				maxTokens: 512,
				pooling: "model",
				prefix: { query: "", passage: "" },
			},
			{
				padId: 0,
				tokenize: (text: string) => [text.length],
				run: async (ids: number[][]) => ({
					data: new Float32Array(ids.flatMap((row) => [row[0] ?? 0, 4, 9])),
					hidden: 3,
				}),
			},
		);
		const [vector] = await embedder.embed(["abc"], "passage");
		close(vector as Float32Array, [0.6, 0.8]);
	});
	test("has the five models as their cards describe them", async () => {
		expect(
			Object.fromEntries(
				Object.entries(MODELS).map(([name, model]) => {
					const { dims, pooling, maxTokens, prefix } = model as {
						dims: number;
						pooling: string;
						maxTokens: number;
						prefix: { query: string; passage: string };
					};
					return [
						name,
						[dims, pooling, maxTokens, prefix.query, prefix.passage],
					];
				}),
			),
		).toEqual({
			"e5-small": [384, "mean", 512, "query: ", "passage: "],
			"granite-107m": [384, "cls", 512, "", ""],
			"arctic-m-v2": [256, "cls", 8192, "query: ", ""],
			"bekko-a25m": [384, "mean", 8192, "", ""],
			"gemma-2": [
				256,
				"model",
				8192,
				"task: search result | query: ",
				"title: none | text: ",
			],
		});
		await expect(loadEmbedder("other", dir)).rejects.toThrow(/unknown model/);
	});
});

describe("score", () => {
	test("turns any text into a words query that the word search takes", () => {
		const db = new DatabaseSync(":memory:");
		db.exec("create virtual table w using fts5(t)");
		db.prepare("insert into w values (?)").run("C++ and ERR_X:42 failed");
		const search = db.prepare("select count(*) as n from w where w match ?");
		for (const text of ['say "hi" - *', "C++", "ERR_X:42", "a:b^c (NOT OR)"]) {
			const match = ftsQuery(text);
			expect(() => search.get(match)).not.toThrow();
		}
		expect(search.get(ftsQuery("ERR_X:42"))).toEqual({ n: 1 });
		expect(ftsQuery('" - * ++')).toBe("");
	});
	test("counts hits per path", () => {
		expect(rankedPaths(["a", "a", "b", "a", "c"])).toEqual(["a", "b", "c"]);
	});
	test("joins two rankings by reciprocal rank", () => {
		// 2 is in both lists: 1/62 + 1/61 beats 1/61 alone.
		expect(
			reciprocalRank(
				[
					[1, 2, 3],
					[2, 4],
				],
				60,
			),
		).toEqual([2, 1, 4, 3]);
	});
	test("measures found in the first 10 and the reciprocal rank per group", () => {
		const q = (lang: string, expected: string) => ({
			q: expected,
			lang,
			target: "de",
			expect: [expected, "other"],
		});
		const ranking = Array.from({ length: 12 }, (_, i) => `p${i}`);
		const result = measureGroups(
			[q("de", "p0"), q("de", "p3"), q("en", "p10")],
			[ranking, ranking, ranking],
		);
		expect(result["de-de"]).toEqual({ queries: 2, found10: 2, mrr10: 0.625 });
		expect(result["en-de"]).toEqual({ queries: 1, found10: 0, mrr10: 0 });
		expect(result.all).toEqual({ queries: 3, found10: 2, mrr10: 0.417 });
	});
	test("takes the best of each language in turns", () => {
		const hit = (path: string, score: number, lang: string) => ({
			path,
			score,
			lang,
		});
		// German pieces score highest throughout, as a model that prefers the question's language has it.
		const ranked = [
			hit("d1", 0.9, "de"),
			hit("d2", 0.89, "de"),
			hit("d3", 0.88, "de"),
			hit("u", 0.6, "unclear"),
			hit("e1", 0.5, "en"),
			hit("c1", 0.4, "code"),
			hit("e1", 0.3, "en"),
			hit("e2", 0.2, "en"),
		];
		expect(takeTurns(ranked)).toEqual([
			"d1",
			"u",
			"d2",
			"e1",
			"c1",
			"d3",
			"e2",
		]);
		expect(takeTurns(ranked, 2)).toEqual(["d1", "u"]);
	});
	test("counts a word as rare when at most 0.1 % of the pieces have it", () => {
		const count: Record<string, number> = {
			wie: 900,
			err42: 1,
			pool: 11,
			x: 0,
		};
		expect(
			rareWords(
				["wie", "err42", "pool", "x"],
				(word) => count[word] ?? 0,
				10_000,
			),
		).toEqual(["err42"]);
	});
	test("takes the largest pool a model can fill in 90 minutes", () => {
		expect(poolFor(20)).toBe(50_000);
		expect(poolFor(5.9)).toBe(15_000);
		expect(poolFor(1)).toBe(4000);
		expect(poolFor(0.1)).toBe(4000);
	});
	test("keeps a smaller pool a part of a larger one", () => {
		const paths = Array.from({ length: 500 }, (_, i) => `p${i % 100}`);
		const larger = new Set(selectEval(paths, new Set(["p7"]), 200));
		const smaller = selectEval(paths, new Set(["p7"]), 50);
		expect(smaller.every((id) => larger.has(id))).toBe(true);
	});
	test("gives a list of less weight less say", () => {
		expect(reciprocalRank([[1, 2], [3]], 60, [1, 0.5])).toEqual([1, 2, 3]);
		expect(reciprocalRank([[1, 2], [2]], 60, [1, 0.5])).toEqual([2, 1]);
	});
	test("says which expected paths are not there", () => {
		expect(
			missingPaths([{ expect: ["a", "b"] }, { expect: ["c"] }], new Set(["b"])),
		).toEqual(["a", "c"]);
	});
	test("orders pieces so that the first part holds its share of each project", () => {
		const ids = Array.from({ length: 10_000 }, (_, i) => i);
		const order = hashOrder(ids);
		expect([...order].sort((a, b) => a - b)).toEqual(ids);
		expect(hashOrder(ids)).toEqual(order);
		// The pieces 0 to 999 are a tenth, as one project could be.
		const part = order.slice(0, 2000).filter((id) => id < 1000).length;
		expect(part).toBeGreaterThan(150);
		expect(part).toBeLessThan(250);
	});
	test("takes every expected piece and fills up by hash", () => {
		const paths = Array.from({ length: 100 }, (_, i) => `p${i % 50}`);
		const chosen = selectEval(paths, new Set(["p7"]), 20);
		expect(chosen.length).toBe(20);
		expect(chosen).toContain(7);
		expect(chosen).toContain(57);
		expect([...chosen].sort((a, b) => a - b)).toEqual(chosen);
		expect(selectEval(paths, new Set(["p7"]), 20)).toEqual(chosen);
		expect(() => selectEval(paths, new Set(["p7"]), 1)).toThrow(/expected/);
	});
});

describe("vector file", () => {
	const floats = (file: string) => {
		const bytes = readFileSync(file);
		return [
			...new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4),
		];
	};
	const job = (calls: string[][], failAt = Number.POSITIVE_INFINITY) => ({
		file: join(dir, "v.f32"),
		fingerprint: "one",
		rows: 6,
		count: 5,
		dims: 2,
		window: 2,
		// Every text goes to its own row, in another order than asked; row 0 stays empty here.
		slotOf: (i: number) => 5 - i,
		textOf: (i: number) => `${i}`,
		embed: async (texts: string[]) => {
			if (calls.length === failAt) throw new Error("stopped");
			calls.push(texts);
			return texts.map((text) => new Float32Array([Number(text), 1]));
		},
	});
	const whole = [0, 0, 4, 1, 3, 1, 2, 1, 1, 1, 0, 1];

	test("goes on where a stopped run was, and never takes it as finished", async () => {
		const first: string[][] = [];
		await expect(embedToFile(job(first, 1))).rejects.toThrow("stopped");
		expect(existsSync(join(dir, "v.f32"))).toBe(false);
		const second: string[][] = [];
		const result = await embedToFile(job(second));
		expect(second.flat()).toEqual(["2", "3", "4"]);
		expect(result.done).toBe(5);
		expect(floats(result.partial)).toEqual(whole);
		result.finish();
		expect(floats(join(dir, "v.f32"))).toEqual(whole);
		const third: string[][] = [];
		expect((await embedToFile(job(third))).done).toBe(5);
		expect(third).toEqual([]);
	});
	test("starts again for other texts or another model", async () => {
		(await embedToFile(job([]))).finish();
		const calls: string[][] = [];
		await embedToFile({ ...job(calls), fingerprint: "two" });
		expect(calls.flat()).toEqual(["0", "1", "2", "3", "4"]);
	});
	test("moves a copy a little, always the same way", () => {
		const source = new Float32Array(unit(Array.from({ length: 384 }, () => 1)));
		const copy = movedCopy(source, 42);
		expect(lengthOf(copy)).toBeCloseTo(1, 5);
		close(copy, movedCopy(source, 42));
		expect([...copy]).not.toEqual([...movedCopy(source, 43)]);
		const cosine = copy.reduce((sum, x, i) => sum + x * (source[i] ?? 0), 0);
		expect(cosine).toBeGreaterThan(0.95);
		expect(cosine).toBeLessThan(0.999);
	});
	test("cuts rows to fewer numbers and makes them of length 1 again", () => {
		const rows = new Float32Array([3, 4, 12, 0, 5, 9]);
		close(cutRows(rows, 3, 2, 2), [0.6, 0.8, 0, 1]);
		close(cutRows(rows, 3, 2, 1), [0.6, 0.8]);
	});
	test("reads one piece by its number", () => {
		put(
			"p.jsonl",
			`${[0, 1, 2].map((id) => JSON.stringify({ id, path: `ü${id}`, text: "ß".repeat(id) })).join("\n")}\n`,
		);
		const pieces = openPieces(join(dir, "p.jsonl"));
		expect(pieces.count).toBe(3);
		expect(pieces.piece(2)).toEqual({ id: 2, path: "ü2", text: "ßß" });
		expect(pieces.piece(0).path).toBe("ü0");
		pieces.close();
	});
});

describe("speed", () => {
	const run = (model: string, turn: number, perSecond: number) => ({
		model,
		turn,
		values: { piecesPerSecond: perSecond, queryMs: 5 },
	});
	test("reports the middle of three runs and says when they differ much", () => {
		const summary = summarise([
			run("a", 1, 20),
			run("a", 2, 25),
			run("a", 3, 21),
			run("b", 1, 10),
			run("b", 2, 10.5),
			run("b", 3, 10.2),
		]);
		expect(summary.a.piecesPerSecond).toEqual({
			median: 21,
			min: 20,
			max: 25,
			spreadPercent: 23.8,
		});
		expect(summary.a.unstable).toEqual(["piecesPerSecond"]);
		expect(summary.a.queryMs.spreadPercent).toBe(0);
		expect(summary.b.unstable).toEqual([]);
		expect(summary.a.runs).toBe(3);
		// From the middle speed: 1,000,000 / 21 / 3600.
		expect(summary.a.hoursForMillion).toBe(13.2);
	});
	test("says which models were not measured", () => {
		const summary = summarise([run("a", 1, 20)], ["a", "b"]);
		expect(summary.a.piecesPerSecond.median).toBe(20);
		expect(summary.b).toBe("not measured");
	});
	test("takes the fastest measured model that passed, or the one named", () => {
		const models = summarise(
			[run("a", 1, 10), run("b", 1, 30), run("c", 1, 20)],
			["a", "b", "c", "d"],
		);
		const passed = (model: string) => model !== "b";
		expect(vectorModel(models, undefined, passed)).toEqual({
			model: "c",
			perSecond: 20,
		});
		expect(vectorModel(models, "a", passed)).toEqual({
			model: "a",
			perSecond: 10,
		});
		expect(() => vectorModel(models, "d", passed)).toThrow(/no speed/);
	});
	test("counts the processors that others kept busy", () => {
		const stat = (user: number, idle: number) =>
			`cpu  ${user} 0 100 ${idle} 50 0 0 0 0 0\ncpu0 1 2 3 4\n`;
		const before = cpuTicks(stat(1000, 5000));
		const after = cpuTicks(stat(7000, 9000));
		// 60 busy seconds in 20 seconds, 40 of them our own: one processor was someone else's.
		expect(outsideCpus(before, after, 40, 20)).toBe(1);
		expect(outsideCpus(before, after, 90, 20)).toBe(0);
	});
	test("gives every model the same pieces, a slow one a part of them", () => {
		const pieces = Array.from({ length: 50_000 }, (_, i) => ({ text: `${i}` }));
		const all = speedSample(pieces, "e5-small");
		expect(all.length).toBe(3000);
		const few = speedSample(pieces, "gemma-2");
		expect(few.length).toBe(500);
		expect(few.every((text) => all.includes(text))).toBe(true);
		// Spread over the whole, not its beginning.
		expect(Number(few.at(-1))).toBeGreaterThan(45_000);
		expect(speedSample(pieces.slice(0, 10), "e5-small").length).toBe(10);
	});
	test("embeds as many as 5 hours at the measured speed allow", () => {
		expect(realNew(950_000, 10)).toBe(180_000);
		expect(realNew(950_000, 10, 1.5)).toBe(54_000);
		expect(() => realNew(950_000, 10, Number("x"))).toThrow(/hours/);
		expect(realNew(950_000, 100)).toBe(950_000);
	});
});

describe("language", () => {
	test("tells German, English and code apart, and says when it cannot", () => {
		expect(
			detectLanguage(
				"Die Fotosynthese ist ein Vorgang, bei dem die Pflanze aus Licht und Wasser Zucker herstellt. Das ist nicht alles.",
			),
		).toBe("de");
		expect(
			detectLanguage(
				"The panel keeps a list of the computers you sign in to. A saved server has a name and an address, and you can edit it.",
			),
		).toBe("en");
		expect(
			detectLanguage(
				"static int probe(struct device *dev)\n{\n\tstruct foo *f;\n\n\t/* this is the first of the two that are needed */\n\tf = devm_kzalloc(dev, sizeof(*f), GFP_KERNEL);\n\tif (!f)\n\t\treturn -ENOMEM;\n\treturn 0;\n}\n",
			),
		).toBe("code");
		expect(detectLanguage("#define A_REG 0x0010\n#define B_REG 0x0014\n")).toBe(
			"code",
		);
		expect(detectLanguage("Berlin, Hamburg, München, 1999")).toBe("unclear");
		expect(detectLanguage("")).toBe("unclear");
	});
});
