import type { JobView } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Progress } from "@/components/ui/progress";

/**
 * A scan that runs: a bar with the percent (or a moving bar while the job cannot tell), and the job's own words under it (the
 * bytes and entries counted so far and the folder it is in). `job` null is a scan that is being started.
 */
export function ScanProgress({
	job,
	note,
}: {
	job: JobView | null;
	/** What the page adds after the numbers. */
	note: string;
}) {
	const percent = job?.progress ?? null;
	return (
		<div className="dsk-scan banner banner-info">
			<div className="bt">
				{/* the numbers change several times a second and stay out of the live region: only the title is announced */}
				<b role="status" aria-live="polite">
					{job ? "Scanning the disks" : "Starting the scan"}
				</b>
				<Progress
					value={percent ?? 0}
					indeterminate={percent === null}
					ariaLabel="Scan progress"
					thin
					right={percent === null ? undefined : `${Math.round(percent)} %`}
				/>
				<p className="dsk-scan-text">
					{job
						? `${job.message || "Starting"}${job.target && !job.message.includes(job.target) ? ` (${job.target})` : ""}. ${note}`
						: "Asking the server to scan. This takes a moment."}
				</p>
			</div>
		</div>
	);
}

/** How a scan ended, when it did not end well; a scan that was done needs no word (its pictures appear). */
export function ScanEnded({ job }: { job: JobView }) {
	if (job.state === "succeeded") return null;
	if (job.state === "cancelled")
		return (
			<Banner kind="info" title="The scan was stopped">
				What it had counted until then is kept as an unfinished scan.
			</Banner>
		);
	return (
		<Banner
			kind="error"
			title={
				job.state === "interrupted"
					? "The scan was interrupted"
					: "The scan failed"
			}
		>
			{job.message || "neod gave no reason."}
		</Banner>
	);
}
