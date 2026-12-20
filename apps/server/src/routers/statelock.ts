import {
	NeoError,
	StateLockStatus,
	UnlockAttemptsInput,
	UnlockAttemptView,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import { authedProcedure, router } from "../trpc.js";

// The router of the unlock log (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 3): when and from where the
// encrypted state was opened or tried. Read-only for the owner's browser session, and nothing for an API token: no MCP tool
// shows or changes it. The only change is dismissing Home's notice about failed tries; it never touches the log.

const PANEL_ONLY = "The unlock log is shown in the panel.";

const panelOnly = authedProcedure.use(({ ctx, next }) => {
	if (ctx.session.tokenId !== undefined || ctx.apiToken !== undefined)
		throw new NeoError("FORBIDDEN", PANEL_ONLY);
	return next();
});

const NOT_CONFIGURED = {
	configured: false,
	lastUnlock: null,
	failedSinceLast: 0,
} as const;

export const statelockRouter = router({
	/** Whether this host uses the encrypted state, the latest good unlock and the wrong passwords since. */
	status: panelOnly
		.output(StateLockStatus)
		.query(({ ctx }) => ctx.services.statelock?.status() ?? NOT_CONFIGURED),

	/** The log, newest first, a page at a time. Empty on a host without the state lock. */
	attempts: panelOnly
		.input(UnlockAttemptsInput)
		.output(z.array(UnlockAttemptView))
		.query(({ ctx, input }) =>
			(ctx.services.statelock?.attempts(input) ?? []).slice(0, input.limit),
		),

	/** Clears Home's "failed unlock tries" item until a newer failed try. The log keeps every row. */
	dismissFailures: panelOnly
		.output(z.object({ ok: z.literal(true) }))
		.mutation(({ ctx }) => {
			const log = ctx.services.statelock;
			if (!log?.configured)
				throw new NeoError("NOT_FOUND", "The state lock is not set up");
			log.dismissFailures();
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "statelock.dismiss-failures",
				ip: ctx.ip,
			});
			return { ok: true as const };
		}),
});
