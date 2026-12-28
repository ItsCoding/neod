import { Icon, type IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { duration, type JobResultView } from "./outcome";
import { visible } from "./text";

const STEP_ICON: Record<JobResultView["steps"][number]["state"], IconName> = {
	pending: "minus",
	running: "loader",
	done: "check",
	failed: "x",
	skipped: "minus",
};

/** Where Settings shows a job's log: there is no page of its own per job. */
export const jobHref = (id: string) =>
	`/settings/about?job=${encodeURIComponent(id)}`;

/** A job: how far it is, its steps, and the way to its log. */
export function JobSteps({
	view,
	title,
	still = false,
}: {
	view: JobResultView;
	title: string;
	/** The job is gone: the step it was at does not spin. */
	still?: boolean;
}) {
	const tone =
		view.state === "done"
			? view.warnings?.length
				? "is-warn"
				: "is-ok"
			: view.state === "failed"
				? "is-bad"
				: view.state === "approval"
					? "is-warn"
					: "";
	return (
		<div className="asst-res-job">
			<div className="asst-res-job-h">
				<b>{title}</b>
				{view.ms !== undefined ? <span>{duration(view.ms)}</span> : null}
			</div>
			{view.pct !== undefined ? (
				<div
					className="asst-res-track"
					role="progressbar"
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={view.pct}
					aria-label={title}
				>
					<span className={tone} style={{ width: `${view.pct}%` }} />
				</div>
			) : null}
			{view.steps.length > 0 ? (
				<ol className="asst-res-steps">
					{view.steps.map((step, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: the steps of a job keep their order
						<li key={i} className={`is-${step.state}`}>
							<Icon
								name={
									still && step.state === "running"
										? "minus"
										: STEP_ICON[step.state]
								}
								spin={!still && step.state === "running"}
							/>
							<span>
								{visible(step.label)}
								<span className="sr-only">, {step.state}</span>
							</span>
						</li>
					))}
				</ol>
			) : null}
			{view.id !== undefined ? (
				<NavLink href={jobHref(view.id)} className="asst-res-joblink">
					Open the job <Icon name="arrow-up-right" />
				</NavLink>
			) : null}
		</div>
	);
}
