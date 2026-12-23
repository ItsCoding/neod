import {
	ApiTokenCallsInput,
	ApiTokenCallView,
	ApiTokenKind,
	ApiTokenView,
	CreateTokenInput,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, criticalStep, router } from "../trpc.js";

// The router of Settings > API tokens (spec 4.6). The tokens are made, listed and ended by the owner in the panel, never by a
// token: a token session (`session.tokenId`) is refused here before anything else, so a stolen token cannot mint a stronger one
// or end the others. Creating one is a critical call (password and code, once). Every change is audited by name and id; the token
// itself is in the answer of `create` and nowhere else.

const PANEL_ONLY = "API tokens are managed in the panel.";

const panelOnly = authedProcedure.use(({ ctx, next }) => {
	if (ctx.session.tokenId !== undefined || ctx.apiToken !== undefined)
		throw new NeoError("FORBIDDEN", PANEL_ONLY);
	return next();
});

function serviceOf(ctx: Context) {
	const tokens = ctx.services.apiTokens;
	if (!tokens)
		throw new NeoError("UNAVAILABLE", "API tokens are not available");
	return tokens;
}

export const apiTokensRouter = router({
	/** The tokens of one kind; without an input, the MCP tokens (the page of Claude Code's tokens shows no upload-only ones). */
	list: panelOnly
		.input(z.strictObject({ kind: ApiTokenKind.default("mcp") }).optional())
		.output(z.array(ApiTokenView))
		.query(({ ctx, input }) => serviceOf(ctx).list(input?.kind ?? "mcp")),

	// A critical call: the owner confirms with password and code first (`auth.confirm`); the refusal of a token comes before it.
	create: panelOnly
		.use(criticalStep)
		.input(CreateTokenInput)
		.output(z.object({ id: z.string(), token: z.string() }))
		.mutation(({ ctx, input }) => {
			const made = serviceOf(ctx).create(input);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "api-token.create",
				target: input.name,
				ip: ctx.ip,
				detail: {
					tokenId: made.id,
					ceiling: input.ceiling,
					allowShell: input.allowShell,
					lifetime: input.lifetime,
					kind: input.kind,
				},
			});
			return made;
		}),

	// Ending a token only takes power away: a plain call.
	revoke: panelOnly
		.input(z.strictObject({ id: z.string().min(1) }))
		.output(z.object({ ok: z.literal(true) }))
		.mutation(({ ctx, input }) => {
			const tokens = serviceOf(ctx);
			const row = tokens.get(input.id);
			if (!row || !tokens.revoke(input.id))
				throw new NeoError("NOT_FOUND", "No such token");
			// ending a computer's token removes the computer, and that is written down for a restore
			if (row.kind === "memory-device")
				ctx.services.memory?.devices.removeByToken(row.id);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "api-token.revoke",
				target: row.name,
				ip: ctx.ip,
				detail: { tokenId: row.id },
			});
			return { ok: true as const };
		}),

	calls: panelOnly
		.input(ApiTokenCallsInput)
		.output(z.array(ApiTokenCallView))
		.query(({ ctx, input }) => {
			const tokens = serviceOf(ctx);
			if (!tokens.get(input.id))
				throw new NeoError("NOT_FOUND", "No such token");
			return tokens.calls(input.id, {
				limit: input.limit,
				before: input.before,
			});
		}),
});
