import type { JobStep, JobView } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Progress } from "@/components/ui/progress";
import { useWatchJob } from "@/lib/use-watch-job";
import { BACKUPS_KEY, useRuns } from "../queries";

/** Steps as a list: done, running, failed, waiting. */
export function StepList({
	steps,
	label,
}: {
	steps: readonly { label: string; state: JobStep["state"] }[];
	label?: string;
}) {
	return (
		<ul className="bk-psteps" aria-label={label}>
			{steps.map((step, i) => (
				<li
					// biome-ignore lint/suspicious/noArrayIndexKey: the steps of a job are in a fixed order
					key={i}
					className={
						step.state === "failed"
							? "is-bad"
							: step.state === "done"
								? "is-done"
								: step.state === "running"
									? "is-now"
									: ""
					}
				>
					<span className="n">
						{step.state === "done" ? (
							<Icon name="check" size="xs" />
						) : step.state === "failed" ? (
							<Icon name="x-circle" size="xs" />
						) : step.state === "running" ? (
							<Icon name="loader" size="xs" />
						) : null}
					</span>
					{step.label}
				</li>
			))}
		</ul>
	);
}

/** A job's steps as a list (done, running, failed, waiting) with its progress bar under it. */
export function JobSteps({ job }: { job: JobView | null }) {
	const steps = job?.steps ?? [];
	return (
		<div data-testid="bk-job-steps">
			{steps.length > 0 ? <StepList steps={steps} /> : null}
			<Progress
				value={job?.progress ?? 0}
				max={100}
				indeterminate={job?.progress == null}
				ariaLabel="Progress of the job"
				thin
			/>
		</div>
	);
}

/** The job's own words while it runs: the running step, else its message. */
export function jobCaption(job: JobView | null): string {
	const step = job?.steps.find((s) => s.state === "running");
	return step?.label ?? job?.message ?? "Working";
}

/** The progress line of a running item or run: a thin bar and the step the job is on. Watches the job when it has one. */
export function RunProgress({ jobId }: { jobId: string | null }) {
	const { job } = useWatchJob(jobId, { invalidate: [BACKUPS_KEY] });
	return (
		<span className="bk-prog-line" data-testid="bk-run-progress">
			<Progress
				value={job?.progress ?? 0}
				max={100}
				indeterminate={job?.progress == null}
				ariaLabel="Backup in progress"
				thin
			/>
			<span>
				{jobCaption(job)}
				{job?.progress != null ? ` · ${Math.round(job.progress)}%` : ""}
			</span>
		</span>
	);
}

/** The progress of the backup that is running for an item (found through its running run). */
export function RunningLine({ itemId }: { itemId: string }) {
	const runs = useRuns(
		{ itemId, results: ["running"], limit: 1 },
		{ running: true },
	);
	return <RunProgress jobId={runs.data?.[0]?.jobId ?? null} />;
}
