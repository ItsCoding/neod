import type { JobStep, JobView } from "@neo/shared";
import { Icon, type IconName } from "@/components/icons";
import { Progress } from "@/components/ui/progress";
import { stepNote } from "./model";

const STEP: Record<JobStep["state"], { icon: IconName; word: string }> = {
	pending: { icon: "circle", word: "Not started" },
	running: { icon: "loader", word: "Running" },
	done: { icon: "check-circle", word: "Done" },
	failed: { icon: "x-circle", word: "Failed" },
};

/**
 * What a screen reader hears of a move or of going back: the name of the step that runs (not every byte), then how it ended. It stays
 * in the dialog from start to end, so that the last change is read out too.
 */
export function StepStatus({
	job,
	ended,
}: {
	job: JobView | null;
	/** The result, once the job is over. */
	ended: string;
}) {
	const running = job?.state === "running" || job?.state === "queued";
	const now = job?.steps.find((s) => s.state === "running");
	return (
		<p className="sr-only" role="status">
			{running ? (now ? now.label : "Waiting to start") : ended}
		</p>
	);
}

/**
 * The steps of a move or of going back, with what happens in the one that runs: the job's own line (how much is copied, how fast) and how
 * far the whole job is.
 */
export function JobSteps({
	job,
	names,
}: {
	job: JobView | null;
	names: { name: string; from: string; to: string };
}) {
	const steps = job?.steps ?? [];
	const running = job?.state === "running" || job?.state === "queued";
	return (
		<>
			{steps.length === 0 ? (
				<p className="dim">Waiting to start…</p>
			) : (
				<ol className="mch-mv-steps" aria-label="Progress">
					{steps.map((step) => {
						// a job that ended leaves no step running
						const state =
							!running && step.state === "running" ? "failed" : step.state;
						const note = stepNote(step.label, state, names);
						return (
							<li key={step.label} className={`is-${state}`}>
								<Icon
									name={STEP[state].icon}
									size="sm"
									spin={state === "running"}
								/>
								<div>
									<b>
										<span className="sr-only">{STEP[state].word}: </span>
										{step.label}
									</b>
									{note ? <small>{note}</small> : null}
									{state === "running" ? (
										<>
											{job?.message ? (
												<small className="mono">{job.message}</small>
											) : null}
											<Progress
												thin
												ariaLabel="How far the whole job is"
												value={job?.progress ?? 0}
												indeterminate={job?.progress === null}
											/>
										</>
									) : null}
								</div>
							</li>
						);
					})}
				</ol>
			)}
		</>
	);
}
