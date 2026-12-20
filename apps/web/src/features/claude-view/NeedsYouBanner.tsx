import type { NeedsYou } from "@neo/server";
import { useCallback, useState } from "react";
import { dismiss, readDismissed } from "./dismissed";

/** The plain sentence of one need. Names and details are the model's text and are shown as text. */
export function needText(need: NeedsYou): string {
	const detail = need.detail ? ` (${need.detail})` : "";
	const who = need.who ?? "A teammate";
	switch (need.kind) {
		case "waiting":
			return `Claude waits for you${detail}`;
		case "teammate-waiting":
			return `${who} waits for you${detail}`;
		case "teammate-idle":
			return `${who} is idle and waits for instructions`;
		case "task-completed":
			return `Task done: ${need.detail ?? "a task"}${need.who ? ` (${need.who})` : ""}`;
	}
}

const keyOf = (need: NeedsYou) => `${need.id}@${need.since}`;

/** The notices of one terminal session that the owner dismissed on this device. */
export function useDismissed(terminalId: string) {
	const [state, setState] = useState(() => ({
		id: terminalId,
		set: readDismissed(terminalId),
	}));
	// another terminal session has its own list
	const dismissed =
		state.id === terminalId ? state.set : readDismissed(terminalId);
	const onDismiss = useCallback(
		(need: NeedsYou) => {
			dismiss(terminalId, keyOf(need));
			setState((before) => ({
				id: terminalId,
				set: new Set(
					before.id === terminalId ? before.set : readDismissed(terminalId),
				).add(keyOf(need)),
			}));
		},
		[terminalId],
	);
	return { dismissed, onDismiss };
}

/**
 * What needs the owner, one line each: Claude waits, a teammate waits or sits idle, a task is done. Each can be dismissed (per
 * device, it comes back only as a new notice). The chat view passes the dismissed set when it needs to know it too.
 */
export function NeedsYouBanner({
	terminalId,
	needs,
	approvalPending,
	onShowTerminal,
	onShowAgent,
	dismissed: given,
	onDismiss: giveDismiss,
}: {
	terminalId: string;
	needs: NeedsYou[];
	/** neo can answer the open dialog from its own card: the banner then does not send the owner to the terminal. */
	approvalPending: boolean;
	onShowTerminal: () => void;
	onShowAgent: (agentId: string) => void;
	dismissed?: ReadonlySet<string>;
	onDismiss?: (need: NeedsYou) => void;
}) {
	const own = useDismissed(terminalId);
	const dismissed = given ?? own.dismissed;
	const onDismiss = giveDismiss ?? own.onDismiss;
	const shown = needs.filter((need) => !dismissed.has(keyOf(need)));
	if (shown.length === 0) return null;
	return (
		<div className="cv-needs" role="status">
			<ul>
				{shown.map((need) => {
					const text = needText(need);
					const terminal =
						(need.kind === "waiting" && !approvalPending) ||
						need.kind === "teammate-waiting";
					return (
						<li key={need.id}>
							<span>{text}</span>
							{terminal ? (
								<button
									type="button"
									className="cv-more"
									onClick={onShowTerminal}
								>
									Answer in the terminal
								</button>
							) : null}
							{need.kind === "teammate-idle" && need.agentId ? (
								<button
									type="button"
									className="cv-more"
									onClick={() => onShowAgent(need.agentId as string)}
								>
									{`Show ${need.who ?? "the agent"}`}
								</button>
							) : null}
							<button
								type="button"
								className="cv-more"
								aria-label={`Dismiss: ${text}`}
								onClick={() => onDismiss(need)}
							>
								Dismiss
							</button>
						</li>
					);
				})}
			</ul>
		</div>
	);
}
