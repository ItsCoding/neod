import type { JobLogTail, JobView } from "@neo/shared";
import type { QueryKey } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import {
	describeJobError,
	layerCaption,
	parseLayerProgress,
} from "@/features/docker/job-text";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { isJobFinal, useWatchJob } from "@/lib/use-watch-job";

/** The final states of a job: nothing changes after them. */
export const JOB_FAILURES = ["failed", "cancelled", "interrupted"] as const;
export const isJobFailure = (job: JobView | null) =>
	job !== null &&
	JOB_FAILURES.includes(job.state as (typeof JOB_FAILURES)[number]);

/** A deploy that ended well without deploying: it found something the owner has to approve first. */
export const waitsForApproval = (job: JobView | null) =>
	job?.state === "succeeded" && job.result?.result === "needs-approval";

/**
 * `jobs.watch` for one job: the view with its steps, and a message when the link broke. `invalidate` (query keys) are fetched again
 * when the job is final, so what it changed shows without a reload (see `useWatchJob`).
 */
export function useJob(
	jobId: string | null,
	options?: { invalidate?: readonly QueryKey[] },
) {
	const { job, linkError, missing } = useWatchJob(jobId, options);
	return { job, linkError, missing };
}

/**
 * `jobs.logTail` from line 0: the lines so far and every new one. A reconnect resumes at `nextLine`, so a line is
 * never shown twice. Returns the lines, whether the log is final and a link error.
 */
export function useJobLog(jobId: string | null) {
	const [lines, setLines] = useState<string[]>([]);
	const [final, setFinal] = useState(false);
	/** The server has no such job (its log was pruned): nothing to retry. */
	const [missing, setMissing] = useState(false);
	/** The sentence of the access policy, once it no longer lets this network read the log. */
	const [refused, setRefused] = useState<string | null>(null);
	const next = useRef(0);
	const [allowed, allowedAgain] = useRetryWhenAllowed();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `allowed` is the trigger of a new subscription
	useEffect(() => {
		setLines([]);
		setFinal(false);
		setMissing(false);
		setRefused(null);
		next.current = 0;
		if (!jobId) return;
		let stopped = false;
		let current: { unsubscribe(): void } | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		const open = () => {
			current = trpcClient.jobs.logTail.subscribe(
				{ id: jobId, fromLine: next.current },
				{
					onData: (tail: JobLogTail) => {
						// The server answers from `fromLine`; ignore anything we already have (a replay after a reconnect).
						const fresh = tail.lines;
						next.current = tail.nextLine;
						if (fresh.length) setLines((prev) => [...prev, ...fresh]);
						if (tail.final) setFinal(true);
					},
					onError: (error: unknown) => {
						if (stopped) return;
						if (neoCode(error) === "NOT_FOUND") {
							setMissing(true);
							return;
						}
						// refused by the access policy: asking again gets the same answer
						if (neoCode(error) === "FORBIDDEN") {
							setRefused(error instanceof Error ? error.message : null);
							allowedAgain();
							return;
						}
						retry = setTimeout(open, 1500);
					},
				},
			);
		};
		open();
		return () => {
			stopped = true;
			if (retry) clearTimeout(retry);
			current?.unsubscribe();
		};
	}, [jobId, allowed, allowedAgain]);
	return { lines, final, missing, refused };
}

/** A failed job's error as a sentence, the raw text behind "Details" (P-29). For a banner that sits next to a `JobLog` with `showError={false}`. */
export function JobErrorText({
	message,
	fallback,
}: {
	message: string | null | undefined;
	fallback: string;
}) {
	const error = describeJobError(message);
	if (!error) return <>{fallback}</>;
	return (
		<>
			{error.summary}
			{error.details ? (
				<details>
					<summary>Details</summary>
					<code className="mono">{error.details}</code>
				</details>
			) : null}
		</>
	);
}

/** Line styling of the deploy log: shell commands, ticks and the closing line. */
export function lineClass(line: string): string {
	if (line.startsWith("$ ")) return "dkr-dl-l is-cmd";
	if (/^(error|fatal)/i.test(line)) return "dkr-dl-l is-err";
	return "dkr-dl-l";
}

/** The dummy's streaming log panel, fed by `jobs.logTail` (the secrets are redacted on the server). */
export function JobLog({
	jobId,
	title = "Deploy log",
	height = 280,
	job,
	showError = true,
	goneText,
}: {
	jobId: string;
	title?: string;
	height?: number;
	/** What to say when the log is not kept any more (the job was forgotten, or it ended with no line at all); without it: "(no output)". */
	goneText?: string;
	/** Show the failed job's error under the log; off where the caller already shows it in its own banner. */
	showError?: boolean;
	/** The job view for the state badge; the component watches the job itself when omitted. */
	job?: JobView | null;
}) {
	const own = useJob(job === undefined ? jobId : null);
	const view = job === undefined ? own.job : job;
	const { lines, final, missing, refused } = useJobLog(jobId);
	const body = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: scroll when lines arrive
	useEffect(() => {
		const el = body.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [lines]);
	const state = view?.state ?? "running";
	// A job that ended (the view says so, or its log is final, or its log is gone) has nothing more to wait for.
	const ended = isJobFinal(view) || final || missing || refused !== null;
	const layers = useMemo(
		() =>
			view?.kind === "image.pull" || view?.kind === "image.update"
				? parseLayerProgress(lines)
				: null,
		[view?.kind, lines],
	);
	const currentStep = view?.steps.find((s) => s.state === "running")?.label;
	const error =
		showError && ended && view && view.state !== "succeeded"
			? describeJobError(view.message)
			: null;
	const gone =
		goneText !== undefined && (missing || (final && lines.length === 0));
	const badge = gone ? null : waitsForApproval(view) ? (
		<Badge kind="warn">Waiting for approval</Badge>
	) : state === "succeeded" ? (
		<Badge kind="running" icon="check">
			Succeeded
		</Badge>
	) : state === "queued" || state === "running" ? (
		<Badge kind="info" dot>
			Running
		</Badge>
	) : (
		<Badge kind="error">{state === "cancelled" ? "Cancelled" : "Failed"}</Badge>
	);
	return (
		<div className="dkr-dl">
			<div className="dkr-dl-h">
				<b>{title}</b>
				<span className="dkr-dl-st">{badge}</span>
			</div>
			{!ended ? (
				<div className="dkr-dl-prog">
					{layers ? (
						<Progress
							value={layers.done}
							max={layers.layers}
							thin
							ariaLabel="Pull progress"
						/>
					) : view?.progress !== null && view?.progress !== undefined ? (
						<Progress value={view.progress} thin ariaLabel="Progress" />
					) : (
						<Progress indeterminate thin ariaLabel="Working" />
					)}
					<div className="dkr-dl-cap">
						<span>
							{layers
								? layerCaption(layers)
								: (currentStep ?? view?.message ?? "Starting…")}
						</span>
						{layers && (currentStep ?? view?.message) ? (
							<span className="t3">{currentStep ?? view?.message}</span>
						) : null}
					</div>
				</div>
			) : null}
			<div
				className="dkr-dl-b scroll-thin"
				ref={body}
				style={{ "--h": `${height}px` } as React.CSSProperties}
				role="log"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable log must be reachable by keyboard
				tabIndex={0}
				aria-label={title}
			>
				{refused ? <div className="dkr-dl-l is-dim">{refused}</div> : null}
				{lines.length === 0 ? (
					refused ? null : gone ? (
						<div className="dkr-dl-l is-dim">{goneText}</div>
					) : ended ? (
						<div className="dkr-dl-l is-dim">(no output)</div>
					) : (
						<div className="dkr-dl-l is-dim">
							<Icon name="loader" size="xs" spin /> Waiting for output…
						</div>
					)
				) : (
					lines.map((line, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: append-only log
						<div key={i} className={lineClass(line)}>
							{line}
						</div>
					))
				)}
			</div>
			{error ? (
				<div className="dkr-dl-err" role="alert">
					{error.summary}
					{error.details ? (
						<details>
							<summary>Details</summary>
							<code>{error.details}</code>
						</details>
					) : null}
				</div>
			) : null}
		</div>
	);
}
