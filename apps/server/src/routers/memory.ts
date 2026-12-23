import {
	MemoryInvite,
	MemoryReceiving,
	NeoError,
	panelOrigin,
} from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, criticalStep, router } from "../trpc.js";

// The Memory app's calls. Everything here is the owner's: a token session is refused before anything else.

const panelOnly = authedProcedure.use(({ ctx, next }) => {
	if (ctx.session.tokenId !== undefined || ctx.apiToken !== undefined)
		throw new NeoError("FORBIDDEN", "Memory is managed in the panel.");
	return next();
});

function memoryOf(ctx: Context) {
	const memory = ctx.services.memory;
	if (!memory) throw new NeoError("UNAVAILABLE", "Memory is switched off");
	return memory;
}

const audit = (ctx: Context, action: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		ip: ctx.ip,
	});

export const memoryRouter = router({
	/** "Add a computer": the command to run there, with a code that is good once. */
	invite: panelOnly.output(MemoryInvite).mutation(({ ctx }) => {
		const memory = memoryOf(ctx);
		// Never the name of the tunnel, and nothing the browser says: computers reach neod by its private name only.
		const names = ctx.services.gateway?.names();
		if (!names)
			throw new NeoError(
				"INVALID",
				"Computers reach neod by its private names. Set up private names first.",
			);
		const invite = memory.invite(panelOrigin(names));
		audit(ctx, "memory.invite");
		return invite;
	}),

	receiving: router({
		/** Whether neod takes what computers send, for the overview. */
		state: panelOnly
			.output(MemoryReceiving)
			.query(({ ctx }) => memoryOf(ctx).receiving.state()),

		// A critical call: the owner looked at the answers after the list of decisions was lost or damaged.
		confirm: panelOnly
			.use(criticalStep)
			.output(MemoryReceiving)
			.mutation(({ ctx }) => {
				const memory = memoryOf(ctx);
				try {
					memory.receiving.confirm();
				} catch {
					throw new NeoError(
						"UNAVAILABLE",
						"The list of decisions cannot be written",
					);
				}
				audit(ctx, "memory.receiving.confirm");
				return memory.receiving.state();
			}),
	}),
});
