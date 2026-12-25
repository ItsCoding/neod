import type { SendView } from "@neo/server";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

/** A submitted row leaves this long after the strip first saw it settled. */
export const SUBMITTED_SHOWN_MS = 10_000;
const OUTPUT_LINES = 12;

const HELD_TEXT: Record<string, string> = {
	busy: "Waiting: Claude is working",
	draft: "Waiting: you have a draft in the terminal",
	waiting: "Waiting: Claude is asking something in the terminal",
	paused: "Waiting: sending is paused",
	terminal:
		"Waiting: the terminal is in use (a menu, vim normal mode or scroll mode)",
	unreachable: "Waiting: the machine did not answer",
	stopped:
		"Waiting: Claude Code is stopped or in the background. Open the terminal and type `fg`.",
	rate: "Waiting: too many messages",
	unknown: "Waiting: Claude is busy",
};

const REFUSED_TEXT: Record<string, string> = {
	kind: "Claude Code did not take this kind of message.",
	command: "Claude Code does not run that command from here.",
	text: "Claude Code did not take that text.",
	dropped: "Claude Code dropped it (a hook or a stop was in the way).",
	"not-busy": "Claude was not working, so there was nothing to stop.",
	panel: "This command opens a panel in the terminal. Run it there.",
	"dialog-opened": "Not sent: a dialog opened in the terminal.",
	"not-in-prompt": "Not sent: the terminal prompt did not show your text.",
	"not-live": "Not sent: Claude Code is not running in this terminal.",
	"not-watched": "Not sent: the chat view was closed before Enter was pressed.",
};

/** The text of a typed message sits in the terminal's prompt, unsent. */
const PASTED_TEXT =
	"Your text is in the terminal prompt. Send or clear it there.";

const FAILED_TEXT: Record<string, string> = {
	unconfirmed:
		"Not confirmed: the terminal may or may not have it. Look there before you send it again.",
	expired: "Not sent: it waited too long.",
	superseded: "Not sent: the session was cleared or replaced.",
	cancelled: "Cancelled.",
	error: "Claude Code could not take it.",
};

/** One sentence for a row that did not end well, or null for rows that did. */
function failure(send: SendView): string | null {
	if (send.state === "refused")
		return REFUSED_TEXT[send.refusedFor ?? "kind"] ?? REFUSED_TEXT.kind ?? null;
	return FAILED_TEXT[send.state] ?? null;
}

function Output({ text }: { text: string }) {
	const [all, setAll] = useState(false);
	const lines = text.split("\n");
	const folded = !all && lines.length > OUTPUT_LINES;
	return (
		<div className="cv-send-out">
			<pre className="cv-send-output cv-pre">
				{folded ? lines.slice(0, OUTPUT_LINES).join("\n") : text}
			</pre>
			{folded ? (
				<button type="button" className="cv-more" onClick={() => setAll(true)}>
					Show all
				</button>
			) : null}
		</div>
	);
}

/**
 * What became of the messages the owner sent from the chat view, newest last. Everything shown is the owner's own words or
 * Claude Code's command output, as plain text.
 */
export function SendStrip({
	sends,
	onCancel,
	onRetry,
	onShowTerminal,
	computer,
}: {
	sends: readonly SendView[];
	onCancel(sendId: string): void;
	/** Puts the message's text in the composer; it never sends by itself. */
	onRetry(text: string): void;
	/** The terminal view, for a message whose text was typed into the prompt and not sent. */
	onShowTerminal?: () => void;
	/** The name of the saved server, when the session is on one. */
	computer?: string;
}) {
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
	// when this strip first saw a submitted row settled: neo's clock and the browser's need not agree
	const seen = useRef(new Map<string, number>());
	const [, tick] = useState(0);
	for (const send of sends)
		if (send.state === "submitted" && !seen.current.has(send.id))
			seen.current.set(send.id, Date.now());
	const hasSubmitted = sends.some(
		(s) => s.state === "submitted" && !dismissed.has(s.id),
	);
	useEffect(() => {
		if (!hasSubmitted) return;
		const timer = setInterval(() => tick((n) => n + 1), 1_000);
		return () => clearInterval(timer);
	}, [hasSubmitted]);

	const now = Date.now();
	const rows = sends.filter((send) => {
		if (dismissed.has(send.id)) return false;
		if (send.state === "submitted") {
			const first = seen.current.get(send.id) ?? now;
			return now - first < SUBMITTED_SHOWN_MS;
		}
		return true;
	});
	if (rows.length === 0) return null;

	return (
		<ul className="cv-sends scroll-thin" aria-label="Sent from this view">
			{rows.map((send) => {
				const problem = failure(send);
				// a cut preview would send less than the owner wrote; a pasted text is in the prompt already
				const retryable =
					problem !== null &&
					send.kind !== "stop" &&
					send.cut !== true &&
					send.pasted !== true;
				return (
					<li key={send.id} className={`cv-send is-${send.state}`}>
						{send.state === "ran" ? (
							<>
								<div className="cv-send-head">
									<span className="cv-send-cmd">/{send.command}</span>
									<span className="grow" />
									<Button
										size="sm"
										variant="ghost"
										onClick={() =>
											setDismissed((set) => new Set(set).add(send.id))
										}
									>
										Dismiss
									</Button>
								</div>
								{(send.output ?? "").trim() === "" ? (
									<span className="cv-send-state">
										Ran. Claude Code shows this command's answer in the
										terminal.
									</span>
								) : (
									<Output text={send.output ?? ""} />
								)}
							</>
						) : (
							<div className="cv-send-head">
								<span className="cv-send-text">{send.preview}</span>
								<span className="cv-send-state">
									{send.state === "queued" || send.state === "offered"
										? send.kind === "command"
											? "Running… Later messages wait for it. Stop is sent only if it ends within 30 seconds."
											: "Sending…"
										: send.state === "held"
											? send.heldFor === "unreachable" && computer
												? `Waiting: ${computer} is away`
												: (HELD_TEXT[send.heldFor ?? "unknown"] ??
													HELD_TEXT.unknown)
											: send.state === "submitted"
												? "Sent"
												: send.state === "stopped"
													? "Stopped"
													: problem}
								</span>
								{send.state === "queued" || send.state === "held" ? (
									<Button
										size="sm"
										variant="ghost"
										onClick={() => onCancel(send.id)}
									>
										Cancel
									</Button>
								) : null}
								{send.pasted === true && problem !== null ? (
									<>
										<span className="cv-send-state">{PASTED_TEXT}</span>
										{onShowTerminal ? (
											<Button
												size="sm"
												variant="ghost"
												onClick={onShowTerminal}
											>
												Open the terminal
											</Button>
										) : null}
									</>
								) : null}
								{problem !== null && send.cut === true ? (
									<span className="cv-send-state">
										The text was too long to show in full: write it again.
									</span>
								) : null}
								{retryable ? (
									<Button
										size="sm"
										variant="ghost"
										onClick={() => onRetry(send.preview)}
									>
										Send again
									</Button>
								) : null}
								{problem !== null ? (
									<Button
										size="sm"
										variant="ghost"
										onClick={() =>
											setDismissed((set) => new Set(set).add(send.id))
										}
									>
										Dismiss
									</Button>
								) : null}
							</div>
						)}
					</li>
				);
			})}
		</ul>
	);
}
