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
	waitsForApproval,
} from "@/features/docker/JobLog";
import { DeployWaiting } from "@/features/docker/stack/Approval";

/**
 * Follows the create job: its steps as they run, the streamed log, and a way back to Review when it fails.
 * Success is reported once through `onSucceeded` (the wizard then opens the stack). A deploy that waits for approval is
 * no success: it is reviewed right here, and `onApproved` hands the wizard the job to follow next.
 */
export function DeployProgress({
	jobId,
	name,
	onSucceeded,
	onApproved,
	onOpenStack,
	onOpenDeployment,
}: {
	jobId: string;
	name: string;
	onSucceeded: (job: JobView) => void;
	onApproved: (jobId: string) => void;
	/** The stack exists even when the deploy failed: open it to read the logs and deploy again. */
	onOpenStack: () => void;
	/** The same job in the stack's Deployments tab: its log stays there after this page is left. */
	onOpenDeployment: () => void;
}) {
	const { job, linkError } = useJob(jobId);
	const announced = useRef(false);
	const waiting = waitsForApproval(job);
	if (job?.state === "succeeded" && !waiting && !announced.current) {
		announced.current = true;
		queueMicrotask(() => onSucceeded(job));
	}
	const failed = isJobFailure(job);
	return (
		<div className="stack-16" data-testid="deploy-progress">
			<div className="dkr-sec">
				<h2>
					{waiting ? `${name} waits for your approval` : `Deploying ${name}`}
				</h2>
				<p className="dkr-sec-d">
					{waiting
						? "The stack exists, but neod did not start it. Review what it asks for here, or later on the stack's page."
						: "Streaming from the host. You can leave this page open; it takes a few seconds to a few minutes, depending on the images."}
				</p>
				<div className="row g8 wrap-f">
					<Button
						size="sm"
						variant="ghost"
						icon="rocket"
						onClick={onOpenDeployment}
					>
						Open in Deployments
					</Button>
					{waiting ? (
						<Button size="sm" variant="ghost" onClick={onOpenStack}>
							Open stack
						</Button>
					) : null}
				</div>
			</div>
			{waiting ? (
				<DeployWaiting
					name={name}
					onStarted={(approved) => onApproved(approved.jobId)}
				/>
			) : null}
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
