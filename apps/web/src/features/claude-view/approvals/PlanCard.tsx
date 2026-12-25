import type { ApprovalView } from "@neo/server";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useKeepMounted } from "@/lib/window";
import { Countdown } from "./Countdown";
import { answerButton, useAnswerLock } from "./context";
import { Extras, FactorNote, FlagLines } from "./Extras";
import { EndedNote, MAX_REASON } from "./PermissionCard";
import { PlanBody } from "./PlanBody";
import { ShownText } from "./ShownText";
import type { AnswerParts } from "./useApprovals";

/** ExitPlanMode: the plan, approved once (Claude goes back to the mode it had before plan mode) or sent back with feedback. */
export function PlanCard({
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
	const [feedback, setFeedback] = useState("");
	const [sending, setBusy] = useState(false);
	// disabled while a send is under way, and for a moment after the cards moved (the dock says so)
	const locked = useAnswerLock();
	const busy = sending || locked;
	// the typed feedback is in this card only
	useKeepMounted(
		view.state === "pending" && now < view.deadline && feedback.trim() !== "",
	);
	if (view.display.type !== "plan") return null;
	const { plan, planFilePath } = view.display;
	const open = view.state === "pending" && now < view.deadline;
	const send = async (parts: AnswerParts) => {
		setBusy(true);
		try {
			await onAnswer(view, parts);
		} finally {
			setBusy(false);
		}
	};
	return (
		<section
			className={`cv-approval${open ? "" : " is-ended"}`}
			aria-label="Plan from Claude"
		>
			<header className="cv-approval-head">
				<b>Claude's plan</b>
			</header>
			<div className="cv-approval-body">
				<FlagLines display={view.display} />
				{planFilePath ? <ShownText value={planFilePath} /> : null}
				<div className="cv-plan">
					<PlanBody plan={plan} />
				</div>
				<Extras display={view.display} />
				{open ? (
					<>
						<FactorNote view={view} />
						<label className="cv-reason">
							<span className="cv-cap">Feedback for Claude (optional)</span>
							<input
								type="text"
								className="input"
								value={feedback}
								maxLength={MAX_REASON}
								onChange={(e) => setFeedback(e.target.value)}
							/>
							<span className="cv-cap">{`${feedback.length}/${MAX_REASON}`}</span>
						</label>
					</>
				) : null}
			</div>
			{open ? (
				<div className="cv-approval-actions">
					<Button
						size="sm"
						variant="primary"
						{...answerButton(busy, () => void send({ verdict: "allow" }))}
					>
						Approve (back to the mode before the plan)
					</Button>
					<Button
						size="sm"
						variant="secondary"
						{...answerButton(
							busy,
							() =>
								void send({
									verdict: "deny",
									...(feedback.trim() !== ""
										? { message: feedback.trim() }
										: {}),
								}),
						)}
					>
						Keep planning
					</Button>
					<Countdown deadline={view.deadline} now={now} />
				</div>
			) : (
				<EndedNote view={view} onShowTerminal={onShowTerminal} />
			)}
		</section>
	);
}
