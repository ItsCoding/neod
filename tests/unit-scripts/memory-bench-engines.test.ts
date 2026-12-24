import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	dropCache,
	exactNeighbours,
	findInFiles,
	percentiles,
} from "../../scripts/memory-bench/lib/measure.mjs";
import {
	ftsQuery,
	reciprocalRank,
} from "../../scripts/memory-bench/lib/rank.mjs";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "memory-bench-engines-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const put = (path: string, content: string | Buffer) => {
	mkdirSync(dirname(join(dir, path)), { recursive: true });
	writeFileSync(join(dir, path), content);
};

describe("word search queries", () => {
	test("quotes every word, so that no character is taken as syntax", () => {
		expect(ftsQuery('say "no" - C++ * ERR_X:42')).toBe(
			'"say" OR "no" OR "C" OR "ERR_X" OR "42"',
		);
	});
	test("is empty when there is no word", () => {
		expect(ftsQuery('  "- * ')).toBe("");
	});
	test("names a repeated word once", () => {
		expect(ftsQuery("a a b a")).toBe('"a" OR "b"');
	});
});

describe("joining two rankings", () => {
	test("puts first what both rankings have high", () => {
		const joined = reciprocalRank([
			[1, 2, 3],
			[2, 4, 1],
		]);
		expect(joined.map((hit) => hit.id)).toEqual([2, 1, 4, 3]);
		expect(joined[0].score).toBeCloseTo(1 / 62 + 1 / 61, 10);
	});
});

describe("percentiles", () => {
	test("takes the value at the nearest rank", () => {
		const times = Array.from({ length: 200 }, (_, i) => 200 - i);
		expect(percentiles(times)).toEqual({ p50: 100, p95: 190, worst: 200 });
	});
	test("has nothing to say about no times", () => {
		expect(percentiles([])).toEqual({ p50: null, p95: null, worst: null });
	});
});

describe("exact neighbours", () => {
	// Four vectors of two numbers on the circle, in two projects.
	const rows = new Float32Array([1, 0, 0, 1, 0.8, 0.6, -1, 0]);
	const run = (chunk: number) => {
		const exact = exactNeighbours({
			queries: [new Float32Array([1, 0])],
			groups: ["b"],
			k: 2,
		});
		for (let at = 0; at < 4; at += chunk)
			exact.add(
				rows.subarray(at * 2, (at + chunk) * 2),
				["a", "b", "a", "b"].slice(at, at + chunk),
			);
		return exact.result();
	};
	test("ranks by the dot product, for all rows and for one project", () => {
		expect(run(4)).toEqual({ all: [[0, 2]], b: [[1, 3]] });
	});
	test("does not depend on how the rows are cut into chunks", () => {
		expect(run(1)).toEqual(run(4));
		expect(run(3)).toEqual(run(4));
	});
});

describe("findInFiles", () => {
	test("finds bytes in any file of a folder, also across a read boundary", () => {
		put("a/deep/file", `${"x".repeat(1020)}NEEDLE-ONE and more`);
		put("b", "only NEEDLE-TWO here");
		const found = findInFiles(
			[dir],
			["NEEDLE-ONE", "NEEDLE-TWO", "NEEDLE-THREE"].map((n) => Buffer.from(n)),
			1024,
		);
		expect(found.map((files) => files.length)).toEqual([1, 1, 0]);
		expect(found[0][0]).toBe(join(dir, "a/deep/file"));
	});
	test("takes a folder that is not there as empty", () => {
		expect(findInFiles([join(dir, "no")], [Buffer.from("x")])).toEqual([[]]);
	});
});

describe("dropCache", () => {
	test("takes empty files and any name, and leaves them as they are", () => {
		put("a/log with space", "");
		put("-dash", "x");
		put("$(touch nothing)", "x".repeat(10_000));
		dropCache([dir]);
		expect(readFileSync(join(dir, "-dash"), "utf8")).toBe("x");
		expect(readFileSync(join(dir, "a/log with space"), "utf8")).toBe("");
	});
});

describe("run.sh for the databases", () => {
	const script = fileURLToPath(
		new URL("../../scripts/memory-bench/run.sh", import.meta.url),
	);
	const run = (stage: string, env: Record<string, string> = {}) => {
		put("bin/docker", `#!/bin/sh\necho "$*" >>"${dir}/docker.log"\n`);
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
	const runs = () =>
		readFileSync(join(dir, "docker.log"), "utf8")
			.split("\n")
			.filter((line) => line.startsWith("run "));

	test("measures one database per container", () => {
		expect(run("qdrant").status).toBe(0);
		expect(runs()).toHaveLength(1);
		expect(runs()[0]).toContain("node bench-engine.mjs qdrant");
		expect(runs()[0]).toContain("--name neod-memory-bench-engine-qdrant ");
		expect(runs()[0]).toContain("--network none");
	});
	test("measures both forms of sqlite-vec", () => {
		expect(run("sqlite-vec").status).toBe(0);
		expect(runs().map((line) => line.split("bench-engine.mjs ")[1])).toEqual([
			"sqlite-vec",
			"sqlite-vec-bit",
		]);
	});
	test("measures each database with one file per project on its own", () => {
		for (const name of [
			"sqlite-per-project",
			"vec1-per-project",
			"zvec-per-project",
		])
			expect(run(name).status).toBe(0);
		expect(runs().map((line) => line.split("bench-engine.mjs ")[1])).toEqual([
			"sqlite-per-project",
			"vec1-per-project",
			"zvec-per-project",
		]);
		expect(runs()[0]).toContain("--network none");
	});
	// One search over many projects takes minutes there: not part of the measurement of the million.
	test("leaves zvec-per-project out of all, but runs it when named", () => {
		const env = {
			MEMORY_BENCH_SAMPLE_SECONDS: "0",
			MEMORY_BENCH_MAX_BUSY: "100000",
		};
		expect(run("all", env).status).toBe(0);
		const all = runs().join("\n");
		expect(all).toContain("node bench-engine.mjs vec1-per-project");
		expect(all).toContain("node compare-words.mjs");
		expect(all).not.toContain("zvec");
	});
	test("compares the word searches of the stored results", () => {
		expect(run("compare-words").status).toBe(0);
		expect(runs()[0]).toContain("node compare-words.mjs");
		expect(runs()[0]).toContain("--network none");
	});
	test("ends an engine that takes longer than its time, and says so", () => {
		// A docker whose measuring container never ends.
		put(
			"bin/docker",
			`#!/bin/sh\ncase "$1 $*" in run*bench-engine*) exec sleep 30 ;; esac\n`,
		);
		chmodSync(join(dir, "bin/docker"), 0o755);
		const ran = spawnSync("sh", [script, "qdrant"], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${join(dir, "bin")}:${process.env.PATH}`,
				MEMORY_BENCH_DIR: join(dir, "data"),
				MEMORY_BENCH_ENGINE_MINUTES: "0.01",
			},
		});
		// The next stage can run.
		expect(ran.status).toBe(0);
		expect(
			JSON.parse(
				readFileSync(join(dir, "data/results/engine-qdrant.json"), "utf8"),
			),
		).toEqual({ failed: "not finished after 0.01 minutes" });
	});
	test("tests the databases under the limits and without network", () => {
		expect(run("test-engines").status).toBe(0);
		expect(runs()[0]).toContain("--network none");
		expect(runs()[0]).toContain("--memory 8g");
		expect(runs()[0]).toContain("node --test");
	});
	test("takes another image, processors and memory from the environment", () => {
		expect(
			run("lancedb", {
				MEMORY_BENCH_IMAGE: "other-image",
				MEMORY_BENCH_CPUSET: "4-7",
				MEMORY_BENCH_MEMORY: "3g",
			}).status,
		).toBe(0);
		expect(runs()[0]).toContain(
			"--cpus 4 --cpuset-cpus 4-7 --memory 3g --memory-swap 3g --network none",
		);
		expect(runs()[0]).toContain("--name other-image-engine-lancedb ");
		expect(readFileSync(join(dir, "docker.log"), "utf8")).toContain(
			"build --tag other-image ",
		);
	});
});
