import type { ApprovalView } from "@neo/server";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useKeepMounted } from "@/lib/window";
import { CardText } from "./CardText";
import { Countdown } from "./Countdown";
import { answerButton, useAnswerLock } from "./context";
import { Extras, FlagLines } from "./Extras";
import { EndedNote } from "./PermissionCard";
import { ShownInline } from "./ShownText";
import type { AnswerParts } from "./useApprovals";

const MAX_ANSWER = 500;

type Question = Extract<
	ApprovalView["display"],
	{ type: "question" }
>["questions"][number];

interface Pick {
	/** Option labels (the raw ones: they are the answer). */
	labels: string[];
	other: boolean;
	text: string;
}
const NONE: Pick = { labels: [], other: false, text: "" };

/** The answer of one question: the labels (joined by ", " for several), or what was typed under Other; null while there is none. */
export function answerOf(pick: Pick | undefined): string | null {
	if (!pick) return null;
	const parts = [...pick.labels];
	if (pick.other && pick.text.trim() !== "") parts.push(pick.text.trim());
	return parts.length > 0 ? parts.join(", ") : null;
}

function Group({
	question,
	index,
	pick,
	onChange,
}: {
	question: Question;
	index: number;
	pick: Pick;
	onChange(next: Pick): void;
}) {
	const name = `q${index}`;
	return (
		<fieldset className="cv-q">
			<legend>
				<b>
					<ShownInline value={question.header} />
				</b>{" "}
				<ShownInline value={question.shownQuestion} />
			</legend>
			{question.options.map((option, o) => {
				const on = pick.labels.includes(option.label);
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: static list
					<label key={o} className="cv-q-option">
						<input
							type={question.multiSelect ? "checkbox" : "radio"}
							name={name}
							checked={on}
							onChange={() =>
								onChange(
									question.multiSelect
										? {
												...pick,
												labels: on
													? pick.labels.filter((l) => l !== option.label)
													: [...pick.labels, option.label],
											}
										: { labels: [option.label], other: false, text: "" },
								)
							}
						/>
						<span>
							<ShownInline value={option.shownLabel} />
							{option.description.text !== "" ? (
								<span className="cv-cap">
									{" "}
									<ShownInline value={option.description} />
								</span>
							) : null}
						</span>
					</label>
				);
			})}
			<label className="cv-q-option">
				<input
					type={question.multiSelect ? "checkbox" : "radio"}
					name={name}
					checked={pick.other}
					onChange={() =>
						onChange(
							question.multiSelect
								? { ...pick, other: !pick.other }
								: { labels: [], other: true, text: pick.text },
						)
					}
				/>
				<span>Other</span>
			</label>
			{pick.other ? (
				<input
					type="text"
					className="input"
					aria-label="Other answer"
					maxLength={MAX_ANSWER}
					value={pick.text}
					onChange={(e) => onChange({ ...pick, text: e.target.value })}
				/>
			) : null}
		</fieldset>
	);
}

/** AskUserQuestion: one group per question, buttons for the options, and Other with a text field. */
export function QuestionCard({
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
	const [picks, setPicks] = useState<Record<number, Pick>>({});
	const [sending, setBusy] = useState(false);
	// disabled while a send is under way, and for a moment after the cards moved (the dock says so)
	const locked = useAnswerLock();
	const busy = sending || locked;
	// the picks and typed answers are in this card only
	useKeepMounted(
		view.state === "pending" &&
			now < view.deadline &&
			Object.keys(picks).length > 0,
	);
	if (view.display.type !== "question") return null;
	const { questions } = view.display;
	const open = view.state === "pending" && now < view.deadline;
	const answers: Record<string, string> = {};
	let complete = true;
	let tooLong = false;
	questions.forEach((question, i) => {
		const answer = answerOf(picks[i]);
		if (answer === null) complete = false;
		else if (answer.length > MAX_ANSWER) tooLong = true;
		else answers[question.question] = answer;
	});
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
			aria-label="Question from Claude"
		>
			<header className="cv-approval-head">
				<b>Claude has a question</b>
			</header>
			<CardText confirm={open && view.class === "critical"}>
				<FlagLines display={view.display} />
				{open ? (
					<>
						{questions.map((question, i) => (
							<Group
								// biome-ignore lint/suspicious/noArrayIndexKey: static list
								key={i}
								question={question}
								index={i}
								pick={picks[i] ?? NONE}
								onChange={(next) => setPicks((all) => ({ ...all, [i]: next }))}
							/>
						))}
						<Extras display={view.display} />
						{tooLong ? (
							<div className="cv-warn">
								An answer can have 500 characters at most.
							</div>
						) : null}
					</>
				) : null}
			</CardText>
			{open ? (
				<div className="cv-approval-actions">
					<Button
						size="sm"
						variant="primary"
						{...answerButton(
							busy,
							() => void send({ verdict: "allow", answers }),
							!complete || tooLong,
						)}
					>
						Submit
					</Button>
					<Button
						size="sm"
						variant="secondary"
						{...answerButton(busy, () => void send({ verdict: "deny" }))}
					>
						Decline
					</Button>
					<Countdown deadline={view.deadline} now={now} />
				</div>
			) : (
				<EndedNote view={view} onShowTerminal={onShowTerminal} />
			)}
		</section>
	);
}
