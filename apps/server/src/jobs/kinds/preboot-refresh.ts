import { NeoError, PrebootRefreshResult } from "@neo/shared";
import { z } from "zod";
import { defineJob } from "../service.js";

// "Rebuild now" of the Encryption card: the root helper runs `neo-preboot refresh --now` (rebuilds the unlock environment of every
// kernel, checks the images, pins the kernel that boots next) and answers with the last lines it printed. The job shows them in its log
// when the helper is done; a run that fails (the helper answers `ok: false`, or the call itself fails) fails the job with the last line.

export const PrebootRefreshParams = z.strictObject({});

export const prebootRefreshJob = defineJob({
	kind: "preboot.refresh",
	params: PrebootRefreshParams,
	steps: () => ["Rebuild the unlock environment"],
	target: () => null,
	run: async (ctx) => {
		ctx.step(0, "running");
		ctx.progress(null, "Rebuilding the unlock environment (about a minute)");
		let result: ReturnType<typeof PrebootRefreshResult.parse>;
		try {
			result = PrebootRefreshResult.parse(
				await ctx.host.helper.call("preboot.refresh", {}),
			);
		} catch (error) {
			ctx.step(0, "failed");
			throw error instanceof NeoError
				? error
				: new Error("The unlock environment could not be rebuilt");
		}
		for (const line of result.lines) ctx.log(line);
		if (!result.ok) {
			ctx.step(0, "failed");
			throw new Error(
				`The unlock environment was not rebuilt: ${result.lines.at(-1) ?? "no message"}`,
			);
		}
		ctx.step(0, "done");
		ctx.progress(100, "The unlock environment was rebuilt");
		return { ok: true };
	},
});
