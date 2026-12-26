import type { ApprovalsMessage, ApprovalView } from "@neo/server";
import type { ClaudeApprovalAnswerInput } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { currentDevice } from "@/features/terminal/device";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { usePageVisible } from "../useClaudeView";

// Answering the dialogs of Claude Code from the chat view. The server decides which card is critical and who answered first; this
// keeps the last message of the watch and turns a tap into one call. What a critical answer or an "Always" lets through is
// confirmed here, in a plain dialog (no password, no code): the answer is sent only after the owner confirmed it. No polling: the
// watch pushes every change, and a hidden page holds no subscription.

export type AnswerParts = Omit<
	ClaudeApprovalAnswerInput,
	"id" | "request" | "deviceId" | "deviceLabel"
>;

const messageOf = (cause: unknown, fallback: string): string =>
	cause instanceof Error && cause.message !== "" ? cause.message : fallback;

/** An answer waiting for the owner's confirmation in the dialog. */
export interface PendingConfirmation {
	request: ApprovalView;
	parts: AnswerParts;
	/** What the owner is about to let through, in plain words. */
	summary: string;
	/** The command line of a Bash call, with hidden characters made visible. */
	command?: string;
}

/** Whether an answer asks the owner to confirm first: what it allows is critical, or it is an "Always". A deny never does. */
export function needsConfirmation(
	request: ApprovalView,
	parts: AnswerParts,
): boolean {
	if (parts.verdict !== "allow") return false;
	return request.class === "critical" || parts.alwaysIndex !== undefined;
}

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
) {
	const queryClient = useQueryClient();
	const shown = usePageVisible();
	const [message, setMessage] = useState<ApprovalsMessage | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState<PendingConfirmation | null>(
		null,
	);

	// another terminal session has its own approvals
	// biome-ignore lint/correctness/useExhaustiveDependencies: the id is the trigger
	useEffect(() => {
		setMessage(null);
		setError(null);
		setConfirming(null);
	}, [terminalId]);

	const [allowed, refused] = useRetryWhenAllowed();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `allowed` is the trigger of a new subscription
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
					if (neoCode(cause) === "FORBIDDEN") refused();
					setError(messageOf(cause, "Answering from neod stopped"));
				},
			},
		);
		return () => subscription.unsubscribe();
	}, [terminalId, enabled, shown, queryClient, allowed, refused]);

	// Switching it on needs what typing into the session needs, no confirmation of its own.
	const arm = useCallback(
		async (scope: "all" | "read-only") => {
			setError(null);
			try {
				await trpcClient.terminal.claude.approvals.arm.mutate({
					id: terminalId,
					scope,
				});
			} catch (cause) {
				setError(
					messageOf(cause, "Answering from neod could not be switched on."),
				);
			}
		},
		[terminalId],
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

	const deliver = useCallback(
		async (request: ApprovalView, parts: AnswerParts) => {
			setError(null);
			const device = currentDevice();
			try {
				await trpcClient.terminal.claude.approvals.answer.mutate({
					...parts,
					id: terminalId,
					request: request.id,
					deviceId: device.id,
					deviceLabel: device.label,
				});
			} catch (cause) {
				setError(messageOf(cause, "The answer was not delivered."));
			}
		},
		[terminalId],
	);

	// A tap that needs no confirmation goes out at once; the others wait for the owner's Confirm in the dialog.
	const answer = useCallback(
		async (request: ApprovalView, parts: AnswerParts) => {
			if (!needsConfirmation(request, parts)) return deliver(request, parts);
			setError(null);
			const command =
				request.display.type === "bash"
					? request.display.command.text
					: undefined;
			setConfirming({
				request,
				parts,
				summary: summaryOf(request, parts, sessionName),
				...(command !== undefined ? { command } : {}),
			});
		},
		[deliver, sessionName],
	);

	/** The owner confirmed: send the answer the dialog held. */
	const confirm = useCallback(async () => {
		if (!confirming) return;
		setConfirming(null);
		await deliver(confirming.request, confirming.parts);
	}, [confirming, deliver]);

	/** The owner cancelled (or closed the dialog): nothing is sent and the card keeps waiting. */
	const cancel = useCallback(() => setConfirming(null), []);

	return { message, error, arm, disarm, answer, confirming, confirm, cancel };
}

export type Approvals = ReturnType<typeof useApprovals>;
