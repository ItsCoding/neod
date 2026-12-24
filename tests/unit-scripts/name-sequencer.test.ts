import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import NameSequencer, {
	splitByDuration,
} from "../integration-real/name-sequencer.js";

const REPO = join(import.meta.dirname, "..", "..");
const seconds: Record<string, number> = JSON.parse(
	readFileSync(join(REPO, "tests/integration-real/file-seconds.json"), "utf8"),
);

const spec = (name: string, project = "integration-real", root = "/repo") =>
	({
		moduleId: `${root}/tests/integration-real/${name}`,
		project: { name: project },
	}) as TestSpecification;
const names = (files: TestSpecification[]) =>
	files.map((f) => f.moduleId.split("/").pop());

const sequencer = (index: number, count: number, root = "/repo") =>
	new NameSequencer({
		config: { root, shard: { index, count } },
	} as never);

/** The paths the project `integration-real` runs, from the disk (the include list of vitest.config.ts). */
function realHostFiles(): string[] {
	const walk = (dir: string): string[] =>
		readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) => {
			const path = `${dir}/${e.name}`;
			if (e.name === "node_modules" || e.name === "dist") return [];
			return e.isDirectory() ? walk(path) : [path];
		});
	const src = ["apps", "packages"].flatMap((top) =>
		readdirSync(join(REPO, top)).flatMap((name) => {
			try {
				return walk(`${top}/${name}/src`);
			} catch {
				return [];
			}
		}),
	);
	return [
		...walk("tests/integration-real").filter((p) => p.endsWith(".test.ts")),
		...src.filter((p) => p.endsWith(".real.test.ts")),
	];
}

describe("the real-host sequencer", () => {
	const all = [
		"b.test.ts",
		"zz-leftovers.test.ts",
		"a.test.ts",
		"d.test.ts",
		"c.test.ts",
		"e.test.ts",
	].map((name) => spec(name));

	it("sorts by path", async () => {
		const sorted = await sequencer(1, 1).sort(all);
		expect(names(sorted)).toEqual([
			"a.test.ts",
			"b.test.ts",
			"c.test.ts",
			"d.test.ts",
			"e.test.ts",
			"zz-leftovers.test.ts",
		]);
	});

	it("puts every file into exactly one shard and the leftovers check into all of them", async () => {
		const seen: string[] = [];
		for (const index of [1, 2, 3]) {
			const mine = await sequencer(index, 3).shard(all);
			const sorted = names(await sequencer(index, 3).sort(mine));
			expect(sorted.at(-1)).toBe("zz-leftovers.test.ts");
			seen.push(...sorted.filter((n) => n !== "zz-leftovers.test.ts"));
		}
		expect(seen.sort()).toEqual([
			"a.test.ts",
			"b.test.ts",
			"c.test.ts",
			"d.test.ts",
			"e.test.ts",
		]);
	});

	it("splits the real-host files of this repository into 12 shards without losing or doubling one", async () => {
		const files = realHostFiles().map(
			(path) =>
				({
					moduleId: join(REPO, path),
					project: { name: "integration-real" },
				}) as TestSpecification,
		);
		const leftovers = "tests/integration-real/zz-leftovers.test.ts";
		const seen: string[] = [];
		for (let index = 1; index <= 12; index++) {
			const mine = (await sequencer(index, 12, REPO).shard(files)).map((f) =>
				relative(REPO, f.moduleId),
			);
			expect(mine.filter((p) => p === leftovers)).toHaveLength(1);
			// more than the leftovers check: no shard starts a dev target for nothing
			expect(mine.length).toBeGreaterThan(1);
			seen.push(...mine.filter((p) => p !== leftovers));
		}
		expect(seen.sort()).toEqual(
			realHostFiles()
				.filter((p) => p !== leftovers)
				.sort(),
		);
	});

	it("uses the measured seconds of the checked-in list", async () => {
		const longest = Object.entries(seconds).sort((a, b) => b[1] - a[1])[0]?.[0];
		expect(longest).toBeDefined();
		const files = Object.keys(seconds).map(
			(path) =>
				({
					moduleId: `/repo/${path}`,
					project: { name: "integration-real" },
				}) as TestSpecification,
		);
		const shards = await Promise.all(
			Array.from({ length: 12 }, (_, i) => sequencer(i + 1, 12).shard(files)),
		);
		const load = shards.map((mine) =>
			mine.reduce((sum, f) => sum + (seconds[f.moduleId.slice(6)] ?? 0), 0),
		);
		const total = Object.values(seconds).reduce((a, b) => a + b, 0);
		// no shard is longer than the longest file or a tenth over an even share
		expect(Math.max(...load)).toBeLessThanOrEqual(
			Math.max(seconds[longest as string] ?? 0, (total / 12) * 1.1),
		);
	});

	it("leaves the files of the other projects to vitest's own split", async () => {
		const unit = ["a", "b", "c", "d", "e", "f", "g"].map((n) =>
			spec(`${n}.test.ts`, "unit"),
		);
		for (const index of [1, 2, 3]) {
			const vitest = new BaseSequencer({
				config: { root: "/repo", shard: { index, count: 3 } },
			} as never);
			expect(names(await sequencer(index, 3).shard(unit))).toEqual(
				names(await vitest.shard(unit)),
			);
		}
	});
});

describe("splitByDuration", () => {
	const self = (path: string) => path;

	it("spreads greedily, longest first, onto the shard with the least so far", () => {
		const list = { a: 10, b: 9, c: 6, d: 5, e: 4 };
		expect(splitByDuration(Object.keys(list), 2, self, list)).toEqual([
			["a", "d", "e"],
			["b", "c"],
		]);
	});

	it("computes the same split whatever order the files come in", () => {
		const list = { a: 3, b: 3, c: 3, d: 3, e: 1 };
		expect(splitByDuration(["e", "c", "a", "d", "b"], 3, self, list)).toEqual(
			splitByDuration(["a", "b", "c", "d", "e"], 3, self, list),
		);
	});

	it("counts a file that is not in the list as the median one", () => {
		// median 5: `new` goes before `short` and after `long`
		const list = { long: 9, mid: 5, short: 1 };
		expect(splitByDuration(["long", "short", "new"], 2, self, list)).toEqual([
			["long"],
			["new", "short"],
		]);
	});

	it("ignores a file of the list that no longer exists", () => {
		const list = { a: 2, b: 2, gone: 100 };
		expect(splitByDuration(["a", "b"], 2, self, list)).toEqual([["a"], ["b"]]);
	});

	it("keeps every file when the list is empty", () => {
		expect(splitByDuration(["b", "a", "c"], 2, self, {})).toEqual([
			["a", "c"],
			["b"],
		]);
	});
});
