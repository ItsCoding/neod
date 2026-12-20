import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { spaceProblem } from "../machines/guard.js";
import { diskSpace, freeBudget, roomProblem } from "./space.js";

const GIB = 2 ** 30;
const disk = (capacityGiB: number, freeGiB: number) => ({
	capacityBytes: capacityGiB * GIB,
	availableBytes: freeGiB * GIB,
});

describe("the room a copy needs, by the rule the machines use", () => {
	test("it fits when what stays free after it is at least the reserve", () => {
		// 100 GiB disk, 10 % reserve: 10 GiB are kept free
		expect(spaceProblem(disk(100, 50), 40 * GIB, 10)).toBeNull();
		expect(spaceProblem(disk(100, 50), 40 * GIB + 1, 10)).toMatch(
			/Not enough free disk space: 40\.0 GB needed, 50\.0 GB free, 10\.0 GB are kept free \(Disk > VM reserve 10 %\)/,
		);
	});

	test("what is already promised to other work counts as used", () => {
		expect(spaceProblem(disk(100, 50), 30 * GIB, 10, 15 * GIB)).not.toBeNull();
	});
});

describe("room for a backup job", () => {
	const deps = (space: ReturnType<typeof disk>, percent = 10) => ({
		statfs: () => space,
		reservePercent: () => percent,
	});

	test("a copy that would eat into the reserve is refused with the sentence of the other restores", async () => {
		const d = deps(disk(100, 20));
		expect(await roomProblem(d, "/x", 5 * GIB)).toBeNull();
		expect(await roomProblem(d, "/x", 15 * GIB)).toMatch(
			/Not enough free disk space.*15\.0 GB needed.*20\.0 GB free.*10\.0 GB are kept free/,
		);
	});

	test("the budget is what is free beyond the reserve, never below zero", async () => {
		expect(await freeBudget(deps(disk(100, 25)), "/x")).toBe(15 * GIB);
		expect(await freeBudget(deps(disk(100, 5)), "/x")).toBe(0);
	});
});

describe("the real disk", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("a folder that does not exist yet is asked about its nearest parent", async () => {
		const base = mkdtempSync(join(tmpdir(), "neo-space-"));
		dirs.push(base);
		const space = await diskSpace(join(base, "not", "made", "yet"));
		expect(space.capacityBytes).toBeGreaterThan(0);
		expect(space.availableBytes).toBeGreaterThanOrEqual(0);
	});
});
