import type { CatalogApp } from "@neo/shared";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { stackHref } from "@/features/docker/format";
import {
	isJobFailure,
	JobLog,
	useJob,
	waitsForApproval,
} from "@/features/docker/JobLog";
import {
	stacksKey,
	volumePlacesKey,
	volumesKey,
} from "@/features/docker/queries";
import { catalogKey } from "../queries";
import { InstalledScreen } from "./InstalledScreen";
import type { Installed } from "./StepReview";

const ICON = {
	done: "check-circle",
	running: "loader",
	failed: "x-circle",
} as const;

/** Follows the first deploy of the new stack. The job runs on without this page. */
export function InstallProgress({
	app,
	installed,
}: {
	app: CatalogApp;
	installed: Installed;
}) {
	const go = useGo();
	const { job, linkError } = useJob(installed.jobId, {
		invalidate: [catalogKey, stacksKey, volumesKey, volumePlacesKey],
	});
	const warnings = installed.warnings.map((warning) => (
		<Banner key={warning} kind="warn" title="Check this">
			{warning}
		</Banner>
	));
	// nothing was started: what the app asks for is allowed on the stack's page first
	if (waitsForApproval(job ?? null))
		return (
			<>
				<h1>Waiting for your approval</h1>
				<p className="sto-sub">
					The stack is there, but nothing runs yet: look at what it asks for on
					its page and allow it there.
				</p>
				{warnings}
				<div className="sto-actions">
					<Button
						size="lg"
						variant="primary"
						onClick={() => go(stackHref(installed.name))}
					>
						Open the stack
					</Button>
				</div>
			</>
		);
	if (job?.state === "succeeded")
		return (
			<>
				{warnings}
				<InstalledScreen app={app} installed={installed} />
			</>
		);
	const failed = isJobFailure(job);
	return (
		<>
			<h1>{failed ? "The install did not finish" : "Installing…"}</h1>
			<p className="sto-sub">
				{failed
					? "The stack is there: its log says why, and it can be deployed again."
					: "You can close this window. It keeps going."}
			</p>
			{warnings}
			{linkError ? (
				<Banner kind="warn" title="The connection was lost">
					The install goes on; reload to see where it is.
				</Banner>
			) : null}
			{job?.steps.length ? (
				<ul className="sto-group sto-jobsteps" aria-label="Steps">
					{job.steps.map((step) => (
						<li className="sto-cell" key={step.label}>
							<Icon
								name={ICON[step.state as keyof typeof ICON] ?? "circle"}
								size="sm"
							/>
							{step.label}
						</li>
					))}
				</ul>
			) : null}
			<JobLog jobId={installed.jobId} title="Log" job={job ?? undefined} />
			<div className="sto-actions">
				<Button
					size="lg"
					variant={failed ? "primary" : "ghost"}
					onClick={() => go(stackHref(installed.name))}
				>
					Open the stack
				</Button>
			</div>
		</>
	);
}
