import { type ReactNode, useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { visible } from "@/features/memory/safe-text";
import { ApprovalChange } from "./ApprovalChange";
import { ApprovalDetails, parseFileCall } from "./ApprovalDetails";
import { parseRollbackCall, RollbackApproval } from "./RollbackApproval";
import { visibleRaw } from "./results/text";
import type { ApprovalAccess } from "./slot";
import type { ApprovalStatus, ApprovalView } from "./tools";

type Head = {
	icon:
		| "check-circle"
		| "x-circle"
		| "alert-circle"
		| "loader"
		| "alert-triangle";
	text: string;
};

const HEAD: Record<ApprovalStatus, Head> = {
	wait: { icon: "alert-circle", text: "Needs your approval" },
	running: { icon: "loader", text: "Running" },
	ran: { icon: "check-circle", text: "Ran" },
	denied: { icon: "x-circle", text: "Denied" },
	stopped: { icon: "x-circle", text: "Stopped" },
	failed: { icon: "alert-triangle", text: "Failed" },
};

/** What the web card says about what comes back (web access spec 4.3). Not more than this: nothing is claimed about safety. */
export const WEB_CARD_NOTE =
	"Results come from the web and may contain instructions meant for the Assistant. Actions still follow this chat's level.";

/** The line above a host shell command: what happens to it. Only a finished call says "Ran", and only a call that never started says "Not run". */
const SHELL_LINE: Record<ApprovalStatus, string> = {
	wait: "Run on host (root-equivalent)",
	running: "Run on host (root-equivalent)",
	ran: "Ran on host (root-equivalent)",
	denied: "Not run",
	stopped: "Stopped (it may have partly run)",
	failed: "Failed on host",
};

/**
 * The question of a call that asks first. It shows what neo knows: the summary and the exact input the model gave (for a host
 * shell call the full command). The buttons call the `assistant.approve` mutation and work only while this chat's run holds the
 * slot and waits; while another chat owns the slot they are disabled, and an answer to a run that ended is not offered at all. After
 * the answer the card says what became of the call (Ran, Denied, Stopped, Failed) from the stored outcome.
 */
export function ApprovalCard({
	view,
	access,
	onAnswer,
	result,
}: {
	view: ApprovalView;
	access: ApprovalAccess;
	/** What came of the call, once it ran and has a view; a host command's output is shown so instead of as plain text. */
	result?: ReactNode;
	/** `grantWeb` is passed only for "Allow for this conversation" on the web card. */
	onAnswer(
		decision: "allow" | "deny",
		grantMachine: boolean,
		grantWeb?: boolean,
	): Promise<void>;
}) {
	// `busy`: an answer is on its way. `answered`: it went through; the buttons stay off until the card leaves the wait (the
	// watch's `approval-closed` can come after the answer resolves, and a second click would only meet "no longer open").
	const [busy, setBusy] = useState(false);
	const [answered, setAnswered] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	const waiting = view.status === "wait";
	const stale = waiting && access.kind === "stale";
	useEffect(() => {
		if (!waiting) setAnswered(false);
	}, [waiting]);
	const answer = async (
		decision: "allow" | "deny",
		grant: boolean,
		grantWeb = false,
	) => {
		setBusy(true);
		setProblem(null);
		try {
			if (grantWeb) await onAnswer(decision, false, true);
			else await onAnswer(decision, grant);
			setAnswered(true);
		} catch (error) {
			setProblem(
				error instanceof Error ? error.message : "The answer was not sent.",
			);
		} finally {
			setBusy(false);
		}
	};
	const disabled = busy || answered || access.kind !== "actionable";
	const head = HEAD[view.status];
	const shell = view.tool === "host_shell";
	// A file tool's card draws the change; input that is not what the tool takes keeps the summary and the exact input.
	const fileCall =
		shell || view.web ? null : parseFileCall(view.tool, view.input);
	// a rollback that puts the stack's files back lists them (final review I-2)
	const rollbackCall =
		shell || view.web ? null : parseRollbackCall(view.tool, view.input);
	const bad =
		stale ||
		view.status === "denied" ||
		view.status === "stopped" ||
		view.status === "failed";
	return (
		<div
			className={`asst-ap${waiting && !stale ? "" : " is-done"}${bad ? " is-deny" : " is-allow"}`}
			data-status={stale ? "stale" : view.status}
		>
			<div className="asst-ap-h">
				<Icon
					name={stale ? "x-circle" : head.icon}
					spin={view.status === "running"}
				/>
				<span className="grow">
					{stale ? "Not answered, the run ended" : head.text}
				</span>
			</div>
			<div className="asst-ap-t">{visible(view.title)}</div>
			{view.lines ? (
				<dl className="asst-ap-rows">
					{view.lines.map((line) => (
						<div key={line.label}>
							<dt>{line.label}</dt>
							<dd dir="auto">{visible(line.text)}</dd>
						</div>
					))}
				</dl>
			) : shell ? (
				<div className="asst-sh">
					<div className="asst-sh-h">
						<Icon name="terminal" />
						{stale ? "Not run" : SHELL_LINE[view.status]}
					</div>
					{view.command !== null ? (
						<pre className="asst-cmd">
							<i>$ </i>
							{visibleRaw(view.command)}
						</pre>
					) : null}
					{view.details ? (
						<pre className="asst-cmd">{visibleRaw(view.details)}</pre>
					) : null}
					{view.output && !result ? (
						<pre className="is-out">{visible(view.output)}</pre>
					) : null}
				</div>
			) : view.web ? (
				<div className="asst-sh">
					<div className="asst-sh-h">
						<Icon name="globe" />
						Looks things up on the web
					</div>
					{view.web.reason ? (
						<div className="asst-web-why">{visible(view.web.reason)}</div>
					) : null}
					{view.web.queries.length > 0 ? (
						<ul className="asst-web-q" aria-label="Planned searches">
							{view.web.queries.map((query, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: the same query may be planned twice; the order is fixed
								<li key={i}>{visible(query)}</li>
							))}
						</ul>
					) : null}
				</div>
			) : view.change ? null : fileCall ? (
				<ApprovalDetails call={fileCall} />
			) : rollbackCall ? (
				<RollbackApproval call={rollbackCall} waiting={waiting && !stale} />
			) : view.details ? (
				<div className="asst-sh">
					<div className="asst-sh-h">
						<Icon name="wrench" />
						{view.machine ? `On ${visible(view.machine)}` : "Input"}
					</div>
					<pre className="asst-cmd">{visibleRaw(view.details)}</pre>
				</div>
			) : null}
			{/* below neod's lines too: a card that has both must not hide what changes */}
			{view.change && !shell && !view.web ? (
				<ApprovalChange
					lines={view.change}
					{...(view.heading && { heading: view.heading })}
				/>
			) : null}
			{result}
			{view.failure ? (
				<div className="asst-ap-n is-bad">{visible(view.failure)}</div>
			) : null}
			{waiting && !stale ? (
				<>
					<div className="asst-ap-a">
						<Button
							variant="primary"
							size="sm"
							disabled={disabled}
							onClick={() => void answer("allow", false)}
						>
							{view.web ? "Allow once" : "Allow"}
						</Button>
						<Button
							size="sm"
							disabled={disabled}
							onClick={() => void answer("deny", false)}
						>
							Deny
						</Button>
						{view.canGrant ? (
							<Button
								variant="ghost"
								size="sm"
								disabled={disabled}
								onClick={() => void answer("allow", true)}
							>
								Allow for this chat
							</Button>
						) : null}
						{view.canGrantWeb ? (
							<Button
								variant="ghost"
								size="sm"
								disabled={disabled}
								onClick={() => void answer("allow", false, true)}
							>
								Allow for this conversation
							</Button>
						) : null}
					</div>
					{view.web ? <div className="asst-ap-n">{WEB_CARD_NOTE}</div> : null}
					{access.kind === "blocked" ? (
						<div className="asst-ap-n">
							The Assistant is working in "{access.ownerTitle}". Open it or stop
							it first.
						</div>
					) : null}
				</>
			) : null}
			{stale ? (
				<div className="asst-ap-n">
					This question was left open when the run ended, so there is nothing to
					answer. Ask the Assistant to try again.
				</div>
			) : null}
			{problem ? (
				<div className="asst-ap-n is-bad" role="alert">
					{problem}
				</div>
			) : null}
		</div>
	);
}
