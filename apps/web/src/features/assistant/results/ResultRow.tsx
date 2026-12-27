import { type JobView, jobViewState, type ToolResultView } from "@neo/shared";
import { type ReactNode, useRef, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { useJob } from "@/features/docker/JobLog";
import { rowLabel, type ToolView, toolDetail } from "../tools";
import { describeResult, type JobResultView } from "./outcome";
import { ResultBody } from "./ResultBody";
import { visible } from "./text";

/** The closed line of a call, with its open part below. A choice by hand stays. */
function Frame({
	tool,
	outcome,
	icon,
	spin = false,
	failed = false,
	opens,
	children,
}: {
	tool: ToolView;
	outcome: string;
	icon: IconName;
	spin?: boolean;
	failed?: boolean;
	opens: boolean;
	children: ReactNode;
}) {
	const [chosen, setChosen] = useState<boolean | null>(null);
	const open = chosen ?? opens;
	const { verb, target } = rowLabel(tool);
	return (
		<div className="asst-m-tool is-result">
			<button
				type="button"
				className={`asst-tool is-${spin ? "run" : failed ? "fail" : "ok"}`}
				aria-expanded={open}
				onClick={() => setChosen(!open)}
			>
				<span className="asst-ti">
					<Icon name={icon} spin={spin} />
				</span>
				<span className="asst-tv">{visible(verb)}</span>
				{target ? <span className="asst-tt">{visible(target)}</span> : null}
				<span className="asst-tr">{visible(outcome)}</span>
				<span className="asst-tc">
					<Icon name="chevron-right" />
				</span>
			</button>
			{open ? children : null}
		</div>
	);
}

/** A job as it is now, in the shape the stored view has. */
function liveView(job: JobView, stored: JobResultView | null): JobResultView {
	const state = jobViewState(job);
	const over = state !== "running" && state !== "waiting";
	return {
		kind: "job",
		state,
		id: job.id,
		...(typeof job.progress === "number" && { pct: job.progress }),
		steps: job.steps.map(({ label, state }) => ({ label, state })),
		...(over && { ms: Math.max(0, job.updatedAt - job.createdAt) }),
		// what was said of the job as it was then: a sentence about where it stood goes once it has moved on
		...(stored?.said && state === stored.state && { said: stored.said }),
		...(stored?.warnings && { warnings: stored.warnings }),
		...(stored?.stack !== undefined && { stack: stored.stack }),
		...(stored?.address !== undefined && { address: stored.address }),
	};
}

/** neod has no job of that id (any more): what was stored is all there is, and nothing of it moves. */
const FORGOTTEN = "neod no longer has this job.";

/** A job as it is followed: what to draw of it, and whether it can still move. */
function useFollowed(stored: JobResultView | null, jobId: string) {
	const { job, linkError, missing = false } = useJob(jobId);
	// a job that is gone says nothing any more: nothing spins for it
	const gone = missing || (!job && linkError !== null);
	const view: JobResultView | null = missing
		? stored && { ...stored, id: undefined, said: [FORGOTTEN] }
		: job
			? liveView(job, stored)
			: stored;
	const seen = useRef(false);
	if (job && view?.state === "running") seen.current = true;
	return { view, gone, missing, seen: seen.current };
}

/**
 * A call with a job that was not over when its view was made, or that still waits for it: the page follows the job. It opens
 * once the job is seen running, and stays open while it is read.
 */
function JobRow({
	tool,
	stored,
	jobId,
}: {
	tool: ToolView;
	stored: JobResultView | null;
	jobId: string;
}) {
	const { view, gone, missing, seen } = useFollowed(stored, jobId);
	if (!view || gone)
		return (
			<Frame
				tool={tool}
				outcome={
					missing
						? "neod no longer has this job"
						: stored
							? "was running when the answer came"
							: "working"
				}
				icon={stored || missing ? "clock" : "loader"}
				spin={!stored && !missing}
				opens={false}
			>
				{view ? (
					<ResultBody tool={tool} view={view} gone />
				) : (
					<div className="asst-tx">{visible(toolDetail(tool))}</div>
				)}
			</Frame>
		);
	const described = describeResult(tool, view);
	const running = view.state === "running";
	return (
		<Frame
			tool={tool}
			outcome={described.outcome}
			icon={running ? "loader" : described.icon}
			spin={running}
			failed={described.failed}
			opens={described.failed || seen}
		>
			<ResultBody tool={tool} view={view} />
		</Frame>
	);
}

/** The id of a job that may still go on, so it is worth following. */
const followed = (view: ToolResultView): string | undefined =>
	view.kind === "job" && (view.state === "running" || view.state === "waiting")
		? view.id
		: undefined;

/** A finished call that has a view. */
export function ResultRow({
	tool,
	view,
}: {
	tool: ToolView;
	view: ToolResultView;
}) {
	const id = followed(view);
	if (id !== undefined)
		return <JobRow tool={tool} stored={view as JobResultView} jobId={id} />;
	const described = describeResult(tool, view);
	return (
		<Frame
			tool={tool}
			outcome={described.outcome}
			icon={described.icon}
			failed={described.failed}
			opens={described.opens}
		>
			<ResultBody tool={tool} view={view} />
		</Frame>
	);
}

/** A call that still waits for a job it named (`data-job`). */
export function WaitingJobRow({
	tool,
	jobId,
}: {
	tool: ToolView;
	jobId: string;
}) {
	return <JobRow tool={tool} stored={null} jobId={jobId} />;
}

function FollowedBody({
	tool,
	stored,
	jobId,
}: {
	tool: ToolView;
	stored: JobResultView | null;
	jobId: string;
}) {
	const { view, gone } = useFollowed(stored, jobId);
	return view ? <ResultBody tool={tool} view={view} gone={gone} /> : null;
}

/**
 * The open part under an approval card: the result of the call, and its job followed as on a row, also while the call still
 * waits for it (`jobId`).
 */
export function CardResult({
	tool,
	view,
	jobId,
	hideCommand = false,
}: {
	tool: ToolView;
	view: ToolResultView | null;
	jobId?: string;
	hideCommand?: boolean;
}) {
	const id = view ? followed(view) : jobId;
	if (id !== undefined)
		return (
			<FollowedBody
				tool={tool}
				stored={view as JobResultView | null}
				jobId={id}
			/>
		);
	return view ? (
		<ResultBody tool={tool} view={view} hideCommand={hideCommand} />
	) : null;
}
