import type { JobView } from "@neo/shared";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

const TERMINAL_FAILURES = ["failed", "cancelled", "interrupted"] as const;

type Props = {
	jobId: string;
	name: string;
	/** Called once with the job when it succeeded. */
	onSucceeded: (job: JobView) => void;
	onBack: () => void;
};

/**
 * Shows the create job's steps as they run (`jobs.watch`). Success hands over to `onSucceeded`; a failure shows the
 * job's message with a way back to the review step.
 */
export function CreateProgress({ jobId, name, onSucceeded, onBack }: Props) {
	const [job, setJob] = useState<JobView | null>(null);
	const [linkError, setLinkError] = useState<string | null>(null);

	// The latest callback is read through a ref, so a new parent render does not resubscribe to the job.
	const succeeded = useRef(onSucceeded);
	succeeded.current = onSucceeded;
	const [allowed, refused] = useRetryWhenAllowed();

	// biome-ignore lint/correctness/useExhaustiveDependencies: `allowed` is the trigger of a new subscription
	useEffect(() => {
		setLinkError(null);
		const subscription = trpcClient.jobs.watch.subscribe(
			{ id: jobId },
			{
				onData: (view: JobView) => {
					setJob(view);
					if (view.state === "succeeded") succeeded.current(view);
				},
				onError: (error: unknown) => {
					if (neoCode(error) === "FORBIDDEN") refused();
					setLinkError(
						error instanceof Error && error.message
							? error.message
							: "Lost the connection to the job. It may still finish.",
					);
				},
			},
		);
		return () => subscription.unsubscribe();
	}, [jobId, allowed, refused]);

	const failed =
		job !== null &&
		TERMINAL_FAILURES.includes(job.state as (typeof TERMINAL_FAILURES)[number]);
	const steps = job?.steps ?? [];
	const done = steps.filter((step) => step.state === "done").length;
	const now = steps.find((step) => step.state === "running");
	// a long step (the copy of an image) says how far it is
	const within = now && job?.progress != null ? job.progress : null;

	return (
		<div className="mch-creating">
			<div className="mch-spin">
				<Icon
					name={failed ? "alert-triangle" : "loader"}
					size="xl"
					spin={!failed}
				/>
			</div>
			<h2>{failed ? `Could not create ${name}` : `Creating ${name}`}</h2>
			{failed ? null : (
				<div className="mch-bar">
					<Progress
						thin
						ariaLabel="Creating the machine"
						value={done + (within ?? 0) / 100}
						max={Math.max(steps.length, 1)}
						indeterminate={steps.length === 0}
					/>
					<p className="mch-step-now" role="status">
						{now ? `${now.label}…` : steps.length ? "Almost done…" : "Queued…"}
					</p>
					{within !== null && job?.message ? (
						<p className="dim t12">{job.message}</p>
					) : null}
				</div>
			)}
			{steps.length ? (
				<ul>
					{steps.map((step) => (
						<li
							key={step.label}
							className={
								step.state === "done"
									? "is-done"
									: step.state === "running"
										? "is-now"
										: step.state === "failed"
											? "is-failed"
											: undefined
							}
						>
							<Icon
								name={
									step.state === "done"
										? "check-circle"
										: step.state === "running"
											? "loader"
											: step.state === "failed"
												? "x-circle"
												: "circle"
								}
								size="sm"
								spin={step.state === "running"}
							/>
							<span>{step.label}</span>
						</li>
					))}
				</ul>
			) : null}
			{failed ? (
				<Banner
					kind="error"
					title="Creating the machine failed"
					action={
						<Button size="sm" onClick={onBack}>
							Back to review
						</Button>
					}
				>
					{job?.message || "The job stopped before the machine was ready."}
				</Banner>
			) : null}
			{linkError ? <Banner kind="warn">{linkError}</Banner> : null}
		</div>
	);
}
