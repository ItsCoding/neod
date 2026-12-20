import type { CommandView, LiveStatus } from "@neo/server";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { parseComposerInput } from "./composer-input";

// Sending from the chat view: the unlock (arm), a prompt, a command, Stop, cancel, and why sending is off right now. The server
// decides everything (it resolves the Claude session itself and judges each command); this only keeps the state the view needs.

const UNLOCK_SUMMARY = ["Send to Claude Code in this session for 10 minutes"];
const NOT_ARMED = /^Unlock sending first/;

export type { CommandView };

function messageOf(cause: unknown, fallback: string): string {
	return cause instanceof Error && cause.message !== ""
		? cause.message
		: fallback;
}

/** A new id for one press of Send; the server answers a repeat of the same id with the message it already has. */
const newClientId = () => crypto.randomUUID();

/** Why sending is off now, or null. First match wins; a session without Claude never has a mod, so it reads as "not running". */
export function blockedReason(
	status: LiveStatus | null,
	armedUntil: number | null,
): string | null {
	if (!status) return "Waiting for the session.";
	if (status.state === "none")
		return "Claude Code is not running in this session.";
	if (status.sender.kind === "none")
		return "The neod mod is not loaded in this Claude session.";
	// the tmux route types into the pane: there is no mod to load or pause
	if (status.sender.kind === "mod" && status.sender.paused)
		return "Sending is paused in the terminal (/neo-resume).";
	if (armedUntil === null) return "Unlock to send.";
	return null;
}

export function useClaudeSend(terminalId: string, status: LiveStatus | null) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const [armedUntil, setArmedUntil] = useState<number | null>(null);
	const [commands, setCommands] = useState<CommandView[]>([]);
	const [error, setError] = useState<string | null>(null);
	const live = useRef(terminalId);
	live.current = terminalId;

	// another terminal session has its own unlock
	useEffect(() => {
		setArmedUntil(null);
		setCommands([]);
		setError(null);
		let stale = false;
		trpcClient.terminal.claude.armed
			.query({ id: terminalId })
			.then((answer) => {
				if (!stale) setArmedUntil(answer.armedUntil);
			})
			.catch(() => {
				// not unlocked, as far as anyone knows
			});
		return () => {
			stale = true;
		};
	}, [terminalId]);

	// the unlock ends by itself
	useEffect(() => {
		if (armedUntil === null) return;
		const timer = setInterval(() => {
			if (Date.now() >= armedUntil) setArmedUntil(null);
		}, 1_000);
		return () => clearInterval(timer);
	}, [armedUntil]);

	// the list of the commands: the mod's own, or (typing through the terminal) the safe ones and the owner's; ask again when the
	// sender changes (or a mod is reloaded to another version)
	const senderKind = status?.sender.kind ?? "none";
	const modVersion = status?.sender.modVersion;
	// biome-ignore lint/correctness/useExhaustiveDependencies: modVersion is a trigger
	useEffect(() => {
		if (senderKind === "none") return;
		let stale = false;
		trpcClient.terminal.claude.commands
			.query({ id: terminalId })
			.then((answer) => {
				if (!stale) setCommands(answer.commands);
			})
			.catch(() => {
				// the chips and the sheet just stay as they were
			});
		return () => {
			stale = true;
		};
	}, [terminalId, senderKind, modVersion]);

	/** Asks the server again; a confirmation given for an approval opens the send window too, and the unlock bar should show it. */
	const refreshArmed = useCallback(() => {
		trpcClient.terminal.claude.armed
			.query({ id: live.current })
			.then((answer) => {
				if (live.current === terminalId) setArmedUntil(answer.armedUntil);
			})
			.catch(() => {
				// the bar stays as it was
			});
	}, [terminalId]);

	const arm = useCallback(async () => {
		setError(null);
		try {
			const answer = await retryAfterConfirm(
				() => trpcClient.terminal.claude.arm.mutate({ id: terminalId }),
				{ summary: UNLOCK_SUMMARY },
			);
			setArmedUntil(answer.armedUntil);
		} catch (cause) {
			if (cause instanceof ConfirmCancelledError) return;
			setError(messageOf(cause, "Sending could not be unlocked."));
		}
	}, [terminalId, retryAfterConfirm]);

	const disarm = useCallback(async () => {
		setError(null);
		try {
			await trpcClient.terminal.claude.disarm.mutate({ id: terminalId });
			setArmedUntil(null);
		} catch (cause) {
			setError(messageOf(cause, "Sending could not be locked."));
		}
	}, [terminalId]);

	/** One call of send; a failure without an answer from the server (the network) is tried once more with the same id. */
	const submit = useCallback(
		async (
			input: Parameters<typeof trpcClient.terminal.claude.send.mutate>[0],
		) => {
			setError(null);
			try {
				try {
					await trpcClient.terminal.claude.send.mutate(input);
				} catch (cause) {
					if (neoCode(cause) !== undefined) throw cause;
					await trpcClient.terminal.claude.send.mutate(input);
				}
				return true;
			} catch (cause) {
				const message = messageOf(cause, "The message was not sent.");
				// the server's word beats the clock: it says the unlock is over
				if (NOT_ARMED.test(message)) setArmedUntil(null);
				setError(message);
				return false;
			}
		},
		[],
	);

	/** `/name args` runs a command, anything else is a prompt. True when neo took it. */
	const send = useCallback(
		async (raw: string): Promise<boolean> => {
			const parsed = parseComposerInput(raw);
			if (parsed.kind === "prompt") {
				if (parsed.text.trim() === "") return false;
				return submit({
					id: terminalId,
					clientId: newClientId(),
					kind: "prompt",
					text: parsed.text,
				});
			}
			if (parsed.command === "") {
				setError("Name a command after the slash.");
				return false;
			}
			return submit({
				id: terminalId,
				clientId: newClientId(),
				kind: "command",
				command: parsed.command,
				...(parsed.args !== "" ? { args: parsed.args } : {}),
			});
		},
		[terminalId, submit],
	);

	const stop = useCallback(
		() => submit({ id: terminalId, clientId: newClientId(), kind: "stop" }),
		[terminalId, submit],
	);

	const cancel = useCallback(
		async (sendId: string) => {
			setError(null);
			try {
				await trpcClient.terminal.claude.cancel.mutate({
					id: terminalId,
					sendId,
				});
			} catch (cause) {
				setError(messageOf(cause, "The message could not be taken back."));
			}
		},
		[terminalId],
	);

	return {
		armedUntil,
		refreshArmed,
		arm,
		disarm,
		send,
		stop,
		cancel,
		commands,
		blocked: blockedReason(status, armedUntil),
		error,
	};
}
