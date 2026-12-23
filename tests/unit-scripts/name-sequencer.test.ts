import { describe, expect, it } from "vitest";
import type { TestSpecification } from "vitest/node";
import NameSequencer from "../integration-real/name-sequencer.js";

const spec = (name: string) =>
	({ moduleId: `/repo/tests/integration-real/${name}` }) as TestSpecification;
const names = (files: TestSpecification[]) =>
	files.map((f) => f.moduleId.split("/").pop());

const sequencer = (index: number, count: number) =>
	new NameSequencer({
		config: { root: "/repo", shard: { index, count } },
	} as never);

describe("the real-host sequencer", () => {
	const all = [
		"b.test.ts",
		"zz-leftovers.test.ts",
		"a.test.ts",
		"d.test.ts",
		"c.test.ts",
		"e.test.ts",
	].map(spec);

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
});
