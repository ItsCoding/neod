import { describe, expect, test } from "vitest";
import { BoxJobStatus } from "./box-stacks.js";

describe("what a box says about a deploy", () => {
	test("its words cannot fake a line or turn text around", () => {
		// a line break and a direction override
		const odd = `a${String.fromCharCode(10)}b${String.fromCharCode(0x202e)}c`;
		const shown = "a\uFFFDb\uFFFDc";
		const status = BoxJobStatus.parse({
			state: "succeeded",
			step: 1,
			percent: 100,
			message: odd,
			result: {
				images: [{ service: odd, image: odd, digest: odd }],
				filesCommit: null,
				filesChanged: null,
				filesNote: odd,
				note: odd,
				durationMs: 1,
				step: odd,
			},
		});
		expect(status).toMatchObject({
			message: shown,
			result: {
				images: [{ service: shown, image: shown, digest: shown }],
				filesNote: shown,
				note: shown,
				step: shown,
			},
		});
	});
});
