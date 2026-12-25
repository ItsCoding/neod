import { createHash } from "node:crypto";
import {
	ClaudeApprovalAnswerInput,
	ClaudeApprovalsArmInput,
	isServerTarget,
	NeoError,
	SessionIdInput,
} from "@neo/shared";
import { auditActor } from "../auth/audit.js";
import { shown } from "../claude-view/approval/display.js";
import type { ApprovalService } from "../claude-view/approval/service.js";
import type { ApprovalsMessage } from "../claude-view/approval/wire.js";
import type { Context } from "../context.js";
import { requirePanelSession, router } from "../trpc.js";
import { changes } from "./changes.js";
import {
	claudeAudit as audit,
	checked,
	claudeProcedure,
} from "./claude-procedure.js";

// Answering the dialogs of Claude Code from the chat view. Every call goes through `claudeProcedure` (the terminal's
// access and transport rules, the panel session only: never an API token, never an Assistant run) and `targetOf` (the session
// exists, runs and lives on the host, on a machine, or on a saved server with the switch on). Where it lives and the Claude
// session are resolved by neod; the client names only the neo terminal session and the request neo showed it. The audit rows
// carry ids and enums, never what was asked or answered; the answer's own row is written by the service.

function serviceOf(ctx: Context): ApprovalService {
	const service = ctx.services?.claudeApprovals;
	if (!service)
		throw new NeoError("UNAVAILABLE", "Answering from neod is not available");
	return service;
}

/**
 * `host`, a machine's name, or a saved server's id while "Claude Code" is switched on for it; anything else is refused.
 */
async function targetOf(ctx: Context, id: string): Promise<string> {
	const session = ctx.terminal?.get(id);
	if (session && session.state !== "ended" && isServerTarget(session.target)) {
		const state = ctx.services?.claudeServers?.status(session.target);
		if (state === "on" || state === "away") return session.target;
	}
	return (await checked(ctx, id)).target;
}

const ownerOf = (ctx: Context): string => requirePanelSession(ctx).id;

/**
 * Who answered, as the server knows it: a short digest of the panel login session, never an id the client names (a
 * stolen cookie could name any device). The client's label is only for the "Already answered on ..." sentence, with its hidden
 * characters made visible.
 */
const deviceOf = (ctx: Context): string =>
	createHash("sha256").update(ownerOf(ctx)).digest("hex").slice(0, 16);
const labelOf = (label: string | undefined): string | undefined =>
	label === undefined
		? undefined
		: (shown(label.slice(0, 60))?.text ?? "device");

export const terminalClaudeApprovalsRouter = router({
	/**
	 * Switches "Answer dialogs from neo" on for this session. Like typing into the terminal session it needs the terminal's access
	 * and nothing more. What an answer allows (a critical request, an "Always") is confirmed in the chat view's own dialog, with
	 * no password or code.
	 */
	arm: claudeProcedure
		.input(ClaudeApprovalsArmInput)
		.mutation(async ({ ctx, input }) => {
			const target = await targetOf(ctx, input.id);
			const service = serviceOf(ctx);
			const plan = await service.prepareArm(target, input.id);
			await service.commitArm(plan, input.scope);
			audit(ctx, "claude.approvals.arm", input.id, {
				machine: target,
				claudeSession: plan.claudeSession,
				scope: input.scope,
			});
			return { ok: true as const };
		}),

	/** Switches it off again: no confirmation, the dialogs wait in the terminal as usual. */
	disarm: claudeProcedure
		.input(SessionIdInput)
		.mutation(async ({ ctx, input }) => {
			const target = await targetOf(ctx, input.id);
			const service = serviceOf(ctx);
			await service.disarm(input.id, "owner");
			audit(ctx, "claude.approvals.disarm", input.id, { machine: target });
			return { ok: true as const };
		}),

	/** The state of the arm and every open request, then again with every change, until the client leaves. */
	watch: claudeProcedure.input(SessionIdInput).subscription(async function* ({
		ctx,
		input,
		signal,
	}): AsyncGenerator<ApprovalsMessage> {
		await targetOf(ctx, input.id);
		const service = serviceOf(ctx);
		yield* changes(
			ctx,
			signal,
			(notify) => service.onChange(input.id, notify),
			() => [service.message(input.id)],
		);
	}),

	/** Answers one request. The first answer wins; a later one learns who answered. A critical one is no different here: the dialog in the chat view is its confirmation. */
	answer: claudeProcedure
		.input(ClaudeApprovalAnswerInput)
		.mutation(async ({ ctx, input }) => {
			await targetOf(ctx, input.id);
			const service = serviceOf(ctx);
			const actor = auditActor(ctx);
			return service.answer(
				input.id,
				{
					request: input.request,
					verdict: input.verdict,
					...(input.message !== undefined ? { message: input.message } : {}),
					...(input.alwaysIndex !== undefined
						? { alwaysIndex: input.alwaysIndex }
						: {}),
					...(input.answers !== undefined ? { answers: input.answers } : {}),
					...(input.content !== undefined ? { content: input.content } : {}),
					deviceId: deviceOf(ctx),
					...(input.deviceLabel !== undefined
						? { deviceLabel: labelOf(input.deviceLabel) as string }
						: {}),
				},
				{ actor: actor.actor, ip: ctx.ip },
			);
		}),
});
