import type { ApprovalView, CriticalReason } from "@neo/server";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useKeepMounted } from "@/lib/window";
import { diffFromStrings, UnifiedDiff } from "../cards/Diff";
import { Folded } from "../cards/Folded";
import { CardText, fitDock } from "./CardText";
import { Countdown } from "./Countdown";
import { answerButton, useAnswerLock } from "./context";
import { Extras, FlagLines } from "./Extras";
import { ShownText } from "./ShownText";
import type { AnswerParts } from "./useApprovals";

export const REASON_TEXT: Record<CriticalReason, string> = {
	bash: "Bash",
	"outside-project": "outside the project",
	"sensitive-path": "changes Claude settings or git hooks",
	mcp: "MCP tool",
	"new-domain": "new domain",
	"other-tool": "other tool",
	always: "remembers your answer",
	bypass: "switches off asking",
	"dangerous-flag": "a risky setting is on",
	"unknown-input": "has settings neod does not know",
	"plan-restores-mode": "may switch the mode back on",
};

const END_TEXT: Record<string, string> = {
	timeout: "Claude Code showed its own dialog.",
	closed: "The dialog closed.",
	"answered-elsewhere": "Answered in the terminal.",
	interrupted: "Claude was interrupted.",
	"session-ended": "The session ended.",
	disarmed: "neod stopped asking for this session.",
	"agent-ended": "The agent that asked has finished.",
	undelivered: "The answer did not reach Claude Code.",
	shutdown: "neod stopped asking for this session.",
};

export const MAX_REASON = 500;

/** Why a card is not waiting any more, in plain words; the terminal is where an unanswered dialog goes on. */
export function endedText(view: ApprovalView): string {
	if (view.state === "answered" && view.answer) {
		const { verdict, deviceLabel } = view.answer;
		// a saved server: written to a connection that may be dying, so neod says no more than that it was sent
		if (view.server)
			return `${verdict === "allow" ? "Allow" : "Deny"} sent${deviceLabel ? ` from ${deviceLabel}` : ""}`;
		const where = deviceLabel ? ` on ${deviceLabel}` : "";
		return `${verdict === "allow" ? "Allowed" : "Denied"}${where}`;
	}
	return END_TEXT[view.endReason ?? "closed"] ?? "This dialog closed.";
}

function Body({ view }: { view: ApprovalView }) {
	const d = view.display;
	switch (d.type) {
		case "bash":
			return (
				<>
					<ShownText value={d.command} command />
					{d.description ? (
						<div className="cv-cap cv-claude-words">
							{"Claude's words: "}
							{d.description.text}
						</div>
					) : null}
				</>
			);
		case "edit":
			return (
				<>
					<ShownText value={d.path} />
					<UnifiedDiff
						hunks={diffFromStrings(d.oldText.text, d.newText.text)}
					/>
					{d.replaceAll ? (
						<div className="cv-cap">Replaces every match</div>
					) : null}
				</>
			);
		case "write":
			return (
				<>
					<ShownText value={d.path} />
					<Folded text={d.content.text} lines={40} />
				</>
			);
		case "fetch":
			return (
				<>
					<ShownText value={d.url} />
					{d.host ? <div className="cv-cap">{`Host: ${d.host}`}</div> : null}
					{d.prompt ? <ShownText value={d.prompt} /> : null}
				</>
			);
		case "mcp":
			return (
				<>
					<div className="cv-cap">{`${d.server} · ${d.tool}`}</div>
					<ShownText value={d.input} />
				</>
			);
		case "generic":
			return (
				<>
					<div className="cv-cap">{d.tool}</div>
					{d.path ? <ShownText value={d.path} /> : null}
					<ShownText value={d.input} />
				</>
			);
		default:
			return null;
	}
}

function chipText(view: ApprovalView, reason: CriticalReason): string {
	if (
		reason === "new-domain" &&
		view.display.type === "fetch" &&
		view.display.host
	)
		return `new domain ${view.display.host}`;
	return REASON_TEXT[reason];
}

/** What a card that no longer waits says, and the way on in the terminal. */
export function EndedNote({
	view,
	onShowTerminal,
}: {
	view: ApprovalView;
	onShowTerminal(): void;
}) {
	return (
		<div className="cv-approval-end">
			<span>
				{view.state === "pending"
					? "Claude Code shows its own dialog now."
					: endedText(view)}
			</span>
			{view.state !== "answered" ? (
				<Button size="sm" variant="secondary" onClick={onShowTerminal}>
					Answer it in the terminal
				</Button>
			) : null}
		</div>
	);
}

/** A permission dialog of Claude Code: what it will run, what it needs from you, and the buttons. */
export function PermissionCard({
	view,
	now,
	onAnswer,
	onShowTerminal,
}: {
	view: ApprovalView;
	now: number;
	onAnswer(view: ApprovalView, parts: AnswerParts): Promise<void>;
	onShowTerminal(): void;
}) {
	const [reason, setReason] = useState("");
	const [always, setAlways] = useState(false);
	const [sending, setBusy] = useState(false);
	// disabled while a send is under way, and for a moment after the cards moved (the dock says so)
	const locked = useAnswerLock();
	const busy = sending || locked;
	const pending = view.state === "pending" && now < view.deadline;
	// the typed reason is in this card only
	useKeepMounted(pending && reason.trim() !== "");
	const send = async (parts: AnswerParts) => {
		setBusy(true);
		try {
			await onAnswer(view, parts);
		} finally {
			setBusy(false);
		}
	};
	const critical = view.class === "critical";
	const card = useRef<HTMLElement>(null);
	// "Always…" opens in the card's text: room is made for it, and its choices are brought into view and get the focus (the
	// list, never a choice: a key press must not answer). A choice that warns is brought into view as a whole.
	useEffect(() => {
		const dock = card.current?.closest<HTMLElement>(".cv-dock");
		if (dock) fitDock(dock);
		const list = always
			? card.current?.querySelector<HTMLElement>(".cv-always")
			: null;
		if (!list) return;
		list.focus({ preventScroll: true });
		// a frame later: the "More below" line has taken its room by then
		const frame = requestAnimationFrame(() => {
			list.scrollIntoView?.({ block: "nearest" });
			list
				.querySelector(".cv-always-warn")
				?.parentElement?.scrollIntoView?.({ block: "nearest" });
		});
		return () => cancelAnimationFrame(frame);
	}, [always]);
	return (
		<section
			ref={card}
			className={`cv-approval${pending ? "" : " is-ended"}${critical ? " is-critical" : ""}`}
			aria-label={`Permission for ${view.tool}`}
		>
			<header className="cv-approval-head">
				<b>{view.tool}</b>
				<div className="cv-chips">
					{view.reasons.map((r) => (
						<span key={r} className="cv-chip">
							{chipText(view, r)}
						</span>
					))}
					{view.readsOutside ? (
						<span className="cv-chip">reads outside the project</span>
					) : null}
					{view.agent ? (
						<span className="cv-chip">{`A subagent asks (${view.agent.type ?? "agent"})`}</span>
					) : null}
					{view.mode ? (
						<span className="cv-chip">{`mode ${view.mode}`}</span>
					) : null}
				</div>
			</header>
			<CardText confirm={pending && critical}>
				<FlagLines display={view.display} />
				<Body view={view} />
				<Extras display={view.display} />
				{pending ? (
					<label className="cv-reason">
						<span className="cv-cap">Reason for Claude (optional)</span>
						<input
							type="text"
							className="input"
							value={reason}
							maxLength={MAX_REASON}
							onChange={(e) => setReason(e.target.value)}
						/>
						<span className="cv-cap">{`${reason.length}/${MAX_REASON}`}</span>
					</label>
				) : null}
				{pending && always ? (
					<ul className="cv-always" aria-label="Always allow" tabIndex={-1}>
						{view.suggestions.map((s) => (
							<li key={s.index}>
								<button
									type="button"
									className="cv-always-item"
									aria-disabled={busy || undefined}
									onClick={
										busy
											? undefined
											: () =>
													void send({
														verdict: "allow",
														alwaysIndex: s.index,
													})
									}
								>
									{s.label}
								</button>
								{s.warning ? (
									<b className="cv-always-warn">{s.warning}</b>
								) : null}
							</li>
						))}
					</ul>
				) : null}
			</CardText>
			{pending ? (
				<div className="cv-approval-actions">
					<Button
						size="sm"
						variant="primary"
						{...answerButton(busy, () => void send({ verdict: "allow" }))}
					>
						Allow
					</Button>
					<Button
						size="sm"
						variant="secondary"
						{...answerButton(
							busy,
							() =>
								void send({
									verdict: "deny",
									...(reason.trim() !== "" ? { message: reason.trim() } : {}),
								}),
						)}
					>
						Deny
					</Button>
					{view.suggestions.length > 0 ? (
						<Button
							size="sm"
							variant="ghost"
							aria-expanded={always}
							onClick={() => setAlways((open) => !open)}
						>
							Always…
						</Button>
					) : null}
					<Countdown deadline={view.deadline} now={now} />
				</div>
			) : (
				<EndedNote view={view} onShowTerminal={onShowTerminal} />
			)}
		</section>
	);
}
