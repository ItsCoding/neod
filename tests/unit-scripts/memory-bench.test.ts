import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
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
import { chunkText } from "../../scripts/memory-bench/lib/chunk.mjs";
import { fetchPinned } from "../../scripts/memory-bench/lib/fetch.mjs";
import { runStage } from "../../scripts/memory-bench/lib/stage.mjs";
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
});
