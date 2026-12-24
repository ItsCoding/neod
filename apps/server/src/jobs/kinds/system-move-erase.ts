import {
	ERASE_METHOD_TEXT,
	NeoError,
	SystemMoveEraseArgs,
	SystemMoveEraseResult,
} from "@neo/shared";
import { defineJob } from "../service.js";

// "Erase the old system disk" (Disk > Drives, after a system move): one call of the root helper's `system-move.erase-old`, which reads the
// record and the drives again, refuses everything that is not exactly the old disk after its keep period, tries the strongest erase the
// drive supports and writes the record last. It can take hours (a drive's own format, or a zero fill); the helper reports the step and the
// bytes written, and a run that was cut can be started again. The answer names the method that worked.

export const SystemMoveEraseParams = SystemMoveEraseArgs;

const UNITS = ["B", "KB", "MB", "GB", "TB"];
function sizeText(bytes: number): string {
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < UNITS.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${unit === 0 ? Math.round(value) : value.toFixed(value < 10 ? 1 : 0).replace(/\.0$/, "")} ${UNITS[unit]}`;
}

export const systemMoveEraseJob = defineJob({
	kind: "system-move.erase",
	params: SystemMoveEraseParams,
	steps: () => ["Erase the old system disk"],
	target: (p) => p.driveId,
	run: async (ctx) => {
		ctx.step(0, "running");
		ctx.progress(null, "Getting ready to erase the old system disk");
		let result: SystemMoveEraseResult;
		try {
			result = SystemMoveEraseResult.parse(
				await ctx.host.helper.call("system-move.erase-old", ctx.params, {
					signal: ctx.signal,
					onProgress: (p) => {
						const known = p.total > 0 && p.bytes > 0;
						ctx.progress(
							known ? Math.min(99, (p.bytes / p.total) * 100) : null,
							known
								? `${p.step}: ${sizeText(p.bytes)} of ${sizeText(p.total)}`
								: p.step,
						);
					},
				}),
			);
		} catch (error) {
			ctx.step(0, "failed");
			throw error instanceof NeoError
				? error
				: new Error("The old system disk could not be erased");
		}
		ctx.log(result.note);
		ctx.step(0, "done");
		ctx.progress(100, `Erased with ${ERASE_METHOD_TEXT[result.method]}`);
		return result;
	},
});
