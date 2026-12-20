import type { JobKind } from "@neo/shared";
import { z } from "zod";
import { defineJob } from "../service.js";

/**
 * Only registered when `NEO_TEST_JOBS=1`. The kind is not in `JobKind`, which stays unchanged: it is typed here and
 * never reachable without the variable. The API shows it as `disk.export` (see `toView`).
 */
export const TEST_SLEEP_KIND = "test.sleep" as unknown as JobKind;

const SLICE_MS = 100;

export const testSleep = defineJob({
	kind: TEST_SLEEP_KIND,
	params: z.object({
		ms: z.number().int().min(0).max(600_000),
		fail: z.boolean().optional(),
		output: z.string().max(10_000).optional(),
	}),
	steps: () => ["Sleep"],
	target: () => null,
	async run(ctx) {
		const { ms, fail, output } = ctx.params;
		ctx.step(0, "running");
		if (output !== undefined) ctx.log(output);
		for (let elapsed = 0; elapsed < ms; elapsed += SLICE_MS) {
			if (ctx.signal.aborted) throw new Error("cancelled");
			ctx.progress(
				Math.floor((elapsed / ms) * 100),
				`Slept ${elapsed} of ${ms} ms`,
			);
			await new Promise((done) =>
				setTimeout(done, Math.min(SLICE_MS, ms - elapsed)),
			);
		}
		if (fail) {
			ctx.step(0, "failed");
			throw new Error("the test job was told to fail");
		}
		ctx.step(0, "done");
		return { sleptMs: ms };
	},
});
