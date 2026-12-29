import { NeoError, StackDataOldId, StackName } from "@neo/shared";
import { z } from "zod";
import { messageOf } from "../../message-of.js";
import { pieceName } from "../../stacks/data/items.js";
import type { StackData } from "../../stacks/data/service.js";
import { defineJob } from "../service.js";

// `stack.data-delete`: old copies of an app's data, for good. Started by "Delete the old copy", and by the deletion of an app with its
// data; nothing else starts it. One that was cut off leaves the copy on the list, and it is deleted from there.

export const StackDataDeleteParams = z.object({
	stack: StackName,
	ids: z.array(StackDataOldId).min(1).max(500),
});
export type StackDataDeleteParams = z.infer<typeof StackDataDeleteParams>;

export function createStackDataDeleteJob(getData: () => StackData) {
	return defineJob({
		kind: "stack.data-delete",
		params: StackDataDeleteParams,
		inProcess: true,
		steps: () => ["Delete the data"],
		target: (p) => p.stack,
		run: async (ctx) => {
			const data = getData();
			ctx.step(0, "running");
			let gone = 0;
			const kept: string[] = [];
			for (const id of ctx.params.ids) {
				ctx.signal.throwIfAborted();
				ctx.progress((100 * gone) / ctx.params.ids.length, "Deleting");
				try {
					const old = await data.removeCopy(id, {
						jobId: ctx.id,
						signal: ctx.signal,
					});
					gone += 1;
					if (old) ctx.log(`${pieceName(old)}: deleted`);
				} catch (error) {
					ctx.signal.throwIfAborted();
					// one that cannot go does not keep the others
					kept.push(messageOf(error));
					ctx.log(messageOf(error));
				}
			}
			if (kept.length > 0)
				throw new NeoError(
					"CONFLICT",
					`${kept.slice(0, 5).join(". ")}${kept.length > 5 ? `, and ${kept.length - 5} more` : ""}. What is left stays on the list of old copies`,
				);
			ctx.step(0, "done");
			return { stack: ctx.params.stack, deleted: gone };
		},
	});
}
