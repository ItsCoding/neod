import type { JobView } from "@neo/shared";
import { useRef } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import {
	isJobFailure,
	JobErrorText,
	JobLog,
	useJob,
} from "@/features/docker/JobLog";

/**
 * Follows the create job: its steps as they run, the streamed log, and a way back to Review when it fails.
 * Success is reported once through `onSucceeded` (the wizard then opens the stack).
 */
export function DeployProgress({
	jobId,
	name,
	onSucceeded,
	onOpenStack,
	onOpenDeployment,
}: {
	jobId: string;
	name: string;
	onSucceeded: (job: JobView) => void;
	/** The stack exists even when the deploy failed: open it to read the logs and deploy again. */
	onOpenStack: () => void;
	/** The same job in the stack's Deployments tab: its log stays there after this page is left. */
	onOpenDeployment: () => void;
}) {
	const { job, linkError } = useJob(jobId);
	const announced = useRef(false);
	if (job?.state === "succeeded" && !announced.current) {
		announced.current = true;
		queueMicrotask(() => onSucceeded(job));
	}
	const failed = isJobFailure(job);
	return (
		<div className="stack-16" data-testid="deploy-progress">
			<div className="dkr-sec">
				<h2>Deploying {name}</h2>
				<p className="dkr-sec-d">
					Streaming from the host. You can leave this page open; it takes a few
					seconds to a few minutes, depending on the images.
				</p>
				<div>
					<Button
						size="sm"
						variant="ghost"
						icon="rocket"
						onClick={onOpenDeployment}
					>
						Open in Deployments
					</Button>
				</div>
			</div>
			{job?.steps.length ? (
				<ul className="dkr-checks card" aria-label="Steps">
					{job.steps.map((step) => (
						<li
							key={step.label}
							className={
								step.state === "done"
									? "is-ok"
									: step.state === "failed"
										? "is-bad"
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
							<div>
								<b>{step.label}</b>
							</div>
						</li>
					))}
				</ul>
			) : null}
			<JobLog
				jobId={jobId}
				title={`Deploy log · ${name}`}
				height={300}
				job={job}
				showError={false}
			/>
			{failed ? (
				<Banner
					kind="error"
					title="The deploy failed"
					action={
						<Button size="sm" onClick={onOpenStack}>
							Open stack
						</Button>
					}
				>
					<JobErrorText
						message={job?.message}
						fallback="The job stopped before the stack was ready. The stack exists, stopped; fix the problem and deploy it again."
					/>
				</Banner>
			) : null}
			{linkError ? <Banner kind="warn">{linkError}</Banner> : null}
		</div>
	);
}
