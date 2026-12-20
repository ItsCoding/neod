import { afterEach, describe, expect, test, vi } from "vitest";

const draws: number[] = [];
const asked: number[] = [];

// Only the random source is replaced: the id has to come from `randomInt(36)` for every character (an unbiased draw),
// not from bytes folded with a modulo, which favours the first characters of the alphabet.
vi.mock("node:crypto", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:crypto")>();
	return {
		...real,
		randomInt: (max: number) => {
			asked.push(max);
			return draws.length > 0 ? (draws.shift() as number) : real.randomInt(max);
		},
	};
});

import { newBackupId } from "./engine.js";

afterEach(() => {
	draws.length = 0;
	asked.length = 0;
});

describe("newBackupId", () => {
	test("is 12 characters of a-z and 0-9", () => {
		for (let i = 0; i < 200; i++)
			expect(newBackupId()).toMatch(/^[a-z0-9]{12}$/);
	});

	test("draws every character from the whole alphabet with randomInt(36)", () => {
		draws.push(0, 1, 25, 26, 35, 10, 0, 35, 9, 20, 30, 5);
		expect(newBackupId()).toBe("abz09ka9ju4f");
		expect(asked).toEqual(Array(12).fill(36));
	});

	test("ids differ", () => {
		const ids = new Set(Array.from({ length: 500 }, () => newBackupId()));
		expect(ids.size).toBe(500);
	});
});
