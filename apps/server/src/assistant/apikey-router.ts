import { z } from "zod";
import { writeAudit } from "../auth/audit.js";
import { authedProcedure, router } from "../trpc.js";
import { assistantOf } from "./feature.js";

// `assistant.apiKey.*` (spec 7). The key is write-only: `status` says whether one is set and its last four characters; nothing
// returns the value. Setting and removing are audited with the owner as actor. The audit row says
// what happened to the key and nothing about it (not even the last four characters). No Assistant tool reaches these procedures.

export const apiKeyRouter = router({
	status: authedProcedure.query(({ ctx }) => assistantOf(ctx).keys.status()),

	/** Stores the key (format checked first; a wrong one gives a fixed sentence that does not repeat it). Returns the status. */
	set: authedProcedure
		.input(z.object({ key: z.string().max(500) }))
		.mutation(({ ctx, input }) => {
			const keys = assistantOf(ctx).keys;
			keys.set(input.key);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				actor: ctx.session?.ownerId,
				action: "assistant.key.set",
				target: "anthropic key",
				ip: ctx.ip,
			});
			return keys.status();
		}),

	remove: authedProcedure.mutation(({ ctx }) => {
		const keys = assistantOf(ctx).keys;
		keys.remove();
		writeAudit(ctx.deps.db, ctx.deps.clock(), {
			actor: ctx.session?.ownerId,
			action: "assistant.key.remove",
			target: "anthropic key",
			ip: ctx.ip,
		});
		return keys.status();
	}),

	/** Asks Anthropic whether the stored key works. The answer is a fixed sentence. */
	test: authedProcedure.mutation(({ ctx }) => assistantOf(ctx).keys.test()),
});
