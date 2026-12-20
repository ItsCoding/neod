import { AssistantSettings } from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import { authedProcedure, router } from "../trpc.js";
import { assistantOf } from "./feature.js";
import { AssistantSettingsChange, writeAssistantSettings } from "./settings.js";

// `assistant.settings.*`: the owner's settings (spec 2.5, 2.8, 9). Owner-only through tRPC (session and CSRF); no Assistant tool can
// reach these procedures or the store. The audit row names the fields that changed, never their values (the house rules are text).

export const settingsRouter = router({
	/** The settings as a run reads them. */
	get: authedProcedure
		.output(AssistantSettings)
		.query(({ ctx }) => assistantOf(ctx).settings()),

	/** Changes any of the fields; the rest stay as they are. Returns what is stored afterwards. */
	set: authedProcedure
		.input(AssistantSettingsChange)
		.output(AssistantSettings)
		.mutation(({ ctx, input }) => {
			const before = assistantOf(ctx).settings();
			const next = writeAssistantSettings(ctx.deps.db, input, ctx.deps.clock());
			const changed = Object.keys(next).filter(
				(key) =>
					JSON.stringify(next[key as keyof typeof next]) !==
					JSON.stringify(before[key as keyof typeof next]),
			);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				actor: ctx.session?.ownerId,
				action: "assistant.settings.set",
				target: changed.length > 0 ? changed.join(", ") : "no change",
				ip: ctx.ip,
			});
			return next;
		}),
});
