import { describe, expect, test } from "vitest";
import { runStartup } from "./startup.js";

describe("the start-up walks", () => {
	test("both run, in order", () => {
		const order: string[] = [];
		runStartup({
			jobs: { sweepFinishedJobSecrets: () => void order.push("keys") },
			leftovers: { collectAll: () => void order.push("leftovers") },
			onError: () => order.push("error"),
		});
		expect(order).toEqual(["keys", "leftovers"]);
	});

	test("one that throws is reported and does not keep the next from running", () => {
		const order: string[] = [];
		runStartup({
			jobs: {
				sweepFinishedJobSecrets: () => {
					throw new Error("the folder is gone");
				},
			},
			leftovers: { collectAll: () => void order.push("leftovers") },
			onError: (error) => order.push((error as Error).message),
		});
		expect(order).toEqual(["the folder is gone", "leftovers"]);
	});
});
