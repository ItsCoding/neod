import { createHash } from "node:crypto";
import {
	ClaudeApprovalAnswerInput,
	ClaudeApprovalsArmInput,
	NeoError,
	SessionIdInput,
} from "@neo/shared";
import { auditActor } from "../auth/audit.js";
import { shown } from "../claude-view/approval/display.js";
import type { ApprovalService } from "../claude-view/approval/service.js";
import type { ApprovalsMessage } from "../claude-view/approval/wire.js";
import type { Context } from "../context.js";
import { consumeConfirmation, requirePanelSession, router } from "../trpc.js";
import { changes } from "./changes.js";
import {
	claudeAudit as audit,
	checked,
	claudeProcedure,
} from "./claude-procedure.js";

// Answering the dialogs of Claude Code from the chat view. Every call goes through `claudeProcedure` (the terminal's
// access and transport rules, the panel session only: never an API token, never an Assistant run) and `checked` (the session
// exists, runs and lives on the host or on a machine). The machine and the Claude session are resolved on the server; the client
// names only the neo terminal session and the request neo showed it. The audit rows carry ids and enums, never what was asked or
// answered; the answer's own row is written by the service.

function serviceOf(ctx: Context): ApprovalService {
	const service = ctx.services?.claudeApprovals;
	if (!service)
		throw new NeoError("UNAVAILABLE", "Answering from neod is not available");
	return service;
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
	 * Switches "Answer dialogs from neo" on for this session. The checks that can fail without the owner's fault (no Claude, the
	 * machine not reachable) run first and keep the confirmation; the confirmation is spent only when the arm can be made.
	 */
	arm: claudeProcedure
		.input(ClaudeApprovalsArmInput)
		.mutation(async ({ ctx, input }) => {
			const { target } = await checked(ctx, input.id);
			const service = serviceOf(ctx);
			const plan = await service.prepareArm(target, input.id);
			consumeConfirmation(ctx);
			await service.commitArm(plan, input.scope);
			// the 10-minute window of the sender: the same unlock opens both, so a tap on a card needs no second confirmation
			service.openSendWindow(ownerOf(ctx), input.id);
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
			const { target } = await checked(ctx, input.id);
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
		await checked(ctx, input.id);
		const service = serviceOf(ctx);
		const owner = ownerOf(ctx);
		yield* changes(
			ctx,
			signal,
			(notify) => service.onChange(input.id, notify),
			() => [service.message(input.id, owner)],
		);
	}),

	/** Answers one request. The first answer wins; a later one learns who answered. A critical one needs a fresh confirmation. */
	answer: claudeProcedure
		.input(ClaudeApprovalAnswerInput)
		.mutation(async ({ ctx, input }) => {
			await checked(ctx, input.id);
			const service = serviceOf(ctx);
			const actor = auditActor(ctx);
			return service.answer(
				input.id,
				ownerOf(ctx),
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
				() => consumeConfirmation(ctx),
				{ actor: actor.actor, ip: ctx.ip },
			);
		}),
});
