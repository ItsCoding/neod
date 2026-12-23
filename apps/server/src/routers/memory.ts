import { MemoryInvite, NeoError } from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import { authedProcedure, router } from "../trpc.js";

// The Memory app's calls. Everything here is the owner's: a token session is refused before anything else.

const panelOnly = authedProcedure.use(({ ctx, next }) => {
	if (ctx.session.tokenId !== undefined || ctx.apiToken !== undefined)
		throw new NeoError("FORBIDDEN", "Memory is managed in the panel.");
	return next();
});

export const memoryRouter = router({
	/** "Add a computer": the command to run there, with a code that is good once. */
	invite: panelOnly.output(MemoryInvite).mutation(({ ctx }) => {
		const memory = ctx.services.memory;
		if (!memory) throw new NeoError("UNAVAILABLE", "Memory is switched off");
		// the name the owner uses now; a changing call always names one of the panel's own
		const invite = memory.invite(
			ctx.origin ?? (ctx.policy.allowedOrigins()[0] as string),
		);
		writeAudit(ctx.deps.db, ctx.deps.clock(), {
			...auditActor(ctx),
			action: "memory.invite",
			ip: ctx.ip,
		});
		return invite;
	}),
});
