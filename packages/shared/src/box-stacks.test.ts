import { describe, expect, test } from "vitest";
import { BoxJobStatus } from "./box-stacks.js";

describe("what a box says about a deploy", () => {
	test("its words cannot fake a line or turn text around", () => {
		// a line break and a direction override
		const odd = `a${String.fromCharCode(10)}b${String.fromCharCode(0x202e)}c`;
		const shown = "a\uFFFDb\uFFFDc";
		const result = {
			images: [{ service: odd, image: odd, digest: odd }],
			filesCommit: null,
			filesChanged: {
				entries: [{ path: odd, change: "M", bytes: 1 }],
				total: 1,
			},
			filesNote: odd,
			note: odd,
			durationMs: 1,
			step: odd,
		};
		const status = BoxJobStatus.parse({
			state: "succeeded",
			step: 1,
			percent: 100,
			message: odd,
			result,
		});
		expect(status).toMatchObject({
			message: shown,
			result: {
				images: [{ service: shown, image: shown, digest: shown }],
				filesChanged: { entries: [{ path: shown }] },
				filesNote: shown,
				note: shown,
				step: shown,
			},
		});
		// a file name longer than a path can be is no answer
		const long = {
			...result,
			filesChanged: {
				entries: [{ path: "a".repeat(4097), change: "A", bytes: 1 }],
				total: 1,
			},
		};
		expect(
			BoxJobStatus.safeParse({
				state: "succeeded",
				step: 1,
				percent: 100,
				message: "",
				result: long,
			}).success,
		).toBe(false);
	});
});
