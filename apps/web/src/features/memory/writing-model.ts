import type {
	MemoryRun,
	MemoryRunNow,
	MemoryRunReason,
	MemoryWritingStatus,
} from "@neo/shared";
import { formatDate, formatDateTime, formatTime } from "@/lib/format";
import { plural } from "./model";

// The words of "Page writing": what stands in the way, what a night did, what "Write now" answered. No React in it.

export interface WritingProblem {
	kind: "info" | "warn";
	title: string;
	text: string;
	/** The way out is the Assistant's settings. */
	key?: boolean;
}

const REASONS: Record<MemoryRunReason, string> = {
	"no-key": "There was no key for the Assistant.",
	limit: "The month’s limit was reached.",
	expired: "Anthropic did not answer within a day.",
	api: "Anthropic could not be reached, or answered with an error.",
	refused: "Anthropic declined the request.",
	gone: "The request was no longer there at Anthropic.",
	model:
		"The run used a model this neod does not know, so nothing was written.",
};

const OUT = new Set(["collecting", "submitting", "waiting", "applying"]);

/** Whether a run is on its way. */
export const running = (status: MemoryWritingStatus) =>
	status.last !== null && OUT.has(status.last.state);

export const limitUsed = (status: MemoryWritingStatus) =>
	status.spentMicros >= status.limitMicros;

/** What to say above the settings, the most pressing first. */
export function writingProblems(
	status: MemoryWritingStatus,
	on: boolean,
): WritingProblem[] {
	const problems: WritingProblem[] = [];
	if (!status.available)
		problems.push({
			kind: "warn",
			title: "neod can’t write pages",
			text: "Notes is switched off, or this server cannot reach Anthropic. Search, facts and the map keep working.",
		});
	else if (!status.keyed)
		problems.push({
			kind: "warn",
			title: "neod can’t write pages",
			text: "There is no key for the Assistant. The pages stay as they are. Search, facts and the map keep working.",
			key: true,
		});
	if (!on)
		problems.push({
			kind: "info",
			title: "Page writing is off",
			text: "Nothing is written and nothing costs money. The pages stay as they are. Search, facts and the map keep working.",
		});
	else if (running(status))
		problems.push(
			status.last?.state === "waiting"
				? {
						kind: "info",
						title: "Waiting for Anthropic",
						text: "This can take up to a day.",
					}
				: {
						kind: "info",
						title: "Writing",
						text: "neod is working on the pages now.",
					},
		);
	else if (status.limitMicros === 0)
		problems.push({
			kind: "warn",
			title: "The limit is $0.00",
			text: "Nothing is written. Raise the limit to have pages written.",
		});
	else if (limitUsed(status) || status.last?.reason === "limit")
		problems.push({
			kind: "warn",
			title: "This month’s limit is used up",
			text: `Writing goes on on ${formatDate(status.resetsAt)}, or now if you raise the limit. What has not been read yet waits.`,
		});
	else if (status.last?.state === "failed")
		problems.push({
			kind: "warn",
			title: "The last writing did not finish",
			text: `${status.last.reason ? REASONS[status.last.reason] : "Something went wrong."} neod tries again the next night.`,
		});
	if (status.mayBeStoredUntil !== null)
		problems.push({
			kind: "info",
			title: "A request may still be stored at Anthropic",
			text: `The key was removed or changed while it was out, so neod could not delete it. Anthropic keeps it for up to 29 days, until ${formatDate(status.mayBeStoredUntil)} at the latest.`,
		});
	return problems;
}

/** When a run was, "24 Dec 2026, 02:00 to 02:14". */
export function runWhen(run: MemoryRun): string {
	const from = formatDateTime(run.startedAt);
	if (run.endedAt === null) return from;
	const sameDay = formatDate(run.startedAt) === formatDate(run.endedAt);
	return `${from} to ${sameDay ? formatTime(run.endedAt) : formatDateTime(run.endedAt)}`;
}

export function runSaid(run: MemoryRun): string {
	if (run.state === "failed")
		return run.reason ? REASONS[run.reason] : "Something went wrong.";
	if (run.state === "stopped")
		return run.reason ? REASONS[run.reason] : "Stopped before it finished.";
	if (run.state === "waiting") return "Waiting for Anthropic.";
	if (run.state !== "done") return "Writing now.";
	if (run.pages === 0 && run.paragraphs === 0)
		return "Nothing new. Nothing was written.";
	return `Wrote or changed ${plural(run.paragraphs, "paragraph")} on ${plural(run.pages, "page")}.`;
}

/** What "Write now" did. */
export const RUN_NOW: Record<MemoryRunNow, string> = {
	started: "Writing has started. It can take up to a day.",
	busy: "neod is writing already.",
	off: "Page writing is off.",
	"no-key": "There is no key for the Assistant.",
	limit: "This month’s limit is used up.",
	nothing: "There is nothing new to write.",
};
