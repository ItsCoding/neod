import {
	AssistantAllow,
	AssistantAppsView,
	AssistantLeaveView,
	AssistantNeedsOwner,
	AssistantQuestionView,
	AssistantReply,
	AssistantRequest,
	AssistantRequestRecord,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { auditActor } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, requirePanelSession, router } from "../trpc.js";

// The Assistant and one app (`network.gateway.assistant.*`). The OK is the owner's click in the panel: an API token, an MCP
// call and an Assistant run are refused before any confirmation is looked at. Only a conversation of the Assistant sends
// requests, and only the one the OK was given for.

const Done = z.strictObject({ ok: z.literal(true) });
const Leave = z.strictObject({ id: z.string().max(100) });
const Route = z.strictObject({ route: z.string().regex(/^[a-z0-9]{12}$/) });

function leavesOf(ctx: Context) {
	const service = ctx.services.assistantAccess;
	if (!ctx.deps.config.features.includes("app-login") || !service)
		throw new NeoError(
			"UNAVAILABLE",
			"This needs sign-in with neod (the feature app-login) and the gateway.",
		);
	return service;
}

const by = (ctx: Context) => ({
	actor: auditActor(ctx).actor ?? "owner",
	ip: ctx.ip,
});

export const assistantAccessRouter = router({
	/** The addresses that can be asked for and the running leave: of the asking conversation, in the panel of any. */
	apps: authedProcedure.output(AssistantAppsView).query(({ ctx }) => {
		if (ctx.assistant) return leavesOf(ctx).apps(ctx.assistant.chatId);
		requirePanelSession(ctx);
		return leavesOf(ctx).apps();
	}),

	/** What the owner is shown before they say yes. */
	question: authedProcedure
		.input(Route)
		.output(AssistantQuestionView)
		.query(({ ctx, input }) => {
			requirePanelSession(ctx);
			return leavesOf(ctx).question(input.route);
		}),

	/** The OK: the panel's session and then the password (a passkey where the address asks for one). */
	allow: authedProcedure
		.input(AssistantAllow)
		.output(AssistantLeaveView)
		.mutation(({ ctx, input }) => {
			const session = requirePanelSession(ctx);
			return leavesOf(ctx).allow(
				session.id,
				input,
				(passkey) =>
					ctx.deps.auth.consumeCritical(
						session,
						passkey ? "passkey" : undefined,
					),
				by(ctx),
			);
		}),

	list: authedProcedure.output(z.array(AssistantLeaveView)).query(({ ctx }) => {
		requirePanelSession(ctx);
		return leavesOf(ctx).list();
	}),

	log: authedProcedure
		.input(Leave)
		.output(z.array(AssistantRequestRecord))
		.query(({ ctx, input }) => {
			requirePanelSession(ctx);
			return leavesOf(ctx).log(input.id);
		}),

	/** No password: ending is always the careful direction. */
	end: authedProcedure
		.input(Leave)
		.output(Done)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			leavesOf(ctx).end(input.id, by(ctx));
			return { ok: true as const };
		}),

	request: authedProcedure
		.input(AssistantRequest)
		.output(z.union([AssistantNeedsOwner, AssistantReply]))
		.mutation(({ ctx, input }) => {
			if (!ctx.assistant)
				throw new NeoError(
					"FORBIDDEN",
					"Only a conversation of the Assistant sends requests to an app.",
				);
			return leavesOf(ctx).request(ctx.assistant.chatId, input);
		}),
});
