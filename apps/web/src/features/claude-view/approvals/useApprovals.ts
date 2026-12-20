import type { ApprovalsMessage, ApprovalView } from "@neo/server";
import type { ClaudeApprovalAnswerInput } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { currentDevice } from "@/features/terminal/device";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { usePageVisible } from "../useClaudeView";

// Answering the dialogs of Claude Code from the chat view. The server decides everything (which card is critical, which proof it
// needs, who answered first); this keeps the last message of the watch and turns a tap into one call. No polling: the watch pushes
// every change, and a hidden page holds no subscription.

export type AnswerParts = Omit<
	ClaudeApprovalAnswerInput,
	"id" | "request" | "deviceId" | "deviceLabel"
>;

const messageOf = (cause: unknown, fallback: string): string =>
	cause instanceof Error && cause.message !== "" ? cause.message : fallback;

/** The line the confirm dialog lists for an answer: what the owner is about to let through, in plain words. */
export function summaryOf(
	request: ApprovalView,
	parts: AnswerParts,
	sessionName: string,
): string {
	const verb = parts.verdict === "allow" ? "Allow" : "Deny";
	const what =
		request.kind === "question"
			? "a question"
			: request.kind === "plan"
				? "a plan"
				: request.kind === "form"
					? `a form of ${request.tool}`
					: request.tool;
	const base = `${verb} ${what} in session ${sessionName}`;
	const always =
		parts.alwaysIndex !== undefined
			? request.suggestions.find((s) => s.index === parts.alwaysIndex)
			: undefined;
	return always ? `${base}, and: ${always.label}` : base;
}

export function useApprovals(
	terminalId: string,
	enabled: boolean,
	sessionName = "this session",
	/** Called after an arm or an answer went through: a confirmation for it opens the send window as well. */
	onConfirmed?: () => void,
) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const shown = usePageVisible();
	const [message, setMessage] = useState<ApprovalsMessage | null>(null);
	const [error, setError] = useState<string | null>(null);

	// another terminal session has its own approvals
	// biome-ignore lint/correctness/useExhaustiveDependencies: the id is the trigger
	useEffect(() => {
		setMessage(null);
		setError(null);
	}, [terminalId]);

	useEffect(() => {
		if (!enabled || !shown) return;
		const subscription = trpcClient.terminal.claude.approvals.watch.subscribe(
			{ id: terminalId },
			{
				onData: (next) => {
					setError(null);
					setMessage(next as ApprovalsMessage);
				},
				onError: (cause: unknown) => {
					if (neoCode(cause) === "UNAUTHENTICATED")
						void queryClient.invalidateQueries({ queryKey: meQueryKey });
					setError(messageOf(cause, "Answering from neod stopped"));
				},
			},
		);
		return () => subscription.unsubscribe();
	}, [terminalId, enabled, shown, queryClient]);

	const arm = useCallback(
		async (scope: "all" | "read-only") => {
			setError(null);
			try {
				await retryAfterConfirm(
					() =>
						trpcClient.terminal.claude.approvals.arm.mutate({
							id: terminalId,
							scope,
						}),
					{
						summary: [
							`Let neod answer Claude Code's dialogs in session ${sessionName} for 24 hours (${scope === "all" ? "all tools" : "read-only tools"})`,
						],
					},
				);
				onConfirmed?.();
			} catch (cause) {
				if (cause instanceof ConfirmCancelledError) return;
				setError(
					messageOf(cause, "Answering from neod could not be switched on."),
				);
			}
		},
		[terminalId, sessionName, retryAfterConfirm, onConfirmed],
	);

	const disarm = useCallback(async () => {
		setError(null);
		try {
			await trpcClient.terminal.claude.approvals.disarm.mutate({
				id: terminalId,
			});
		} catch (cause) {
			setError(
				messageOf(cause, "Answering from neod could not be switched off."),
			);
		}
	}, [terminalId]);

	const answer = useCallback(
		async (request: ApprovalView, parts: AnswerParts) => {
			setError(null);
			const device = currentDevice();
			try {
				await retryAfterConfirm(
					() =>
						trpcClient.terminal.claude.approvals.answer.mutate({
							...parts,
							id: terminalId,
							request: request.id,
							deviceId: device.id,
							deviceLabel: device.label,
						}),
					{ summary: [summaryOf(request, parts, sessionName)] },
				);
				onConfirmed?.();
			} catch (cause) {
				if (cause instanceof ConfirmCancelledError) return;
				setError(messageOf(cause, "The answer was not delivered."));
			}
		},
		[terminalId, sessionName, retryAfterConfirm, onConfirmed],
	);

	return { message, error, arm, disarm, answer };
}

export type Approvals = ReturnType<typeof useApprovals>;
