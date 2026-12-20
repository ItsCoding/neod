import { useState } from "react";
import { Button } from "@/components/ui/button";
import { JobLog } from "@/features/docker/JobLog";

/** What the log of a run says when its job was forgotten. */
export const LOG_GONE = "The log of this run is no longer kept";

/**
 * "Show log" of one run of a server item: the log of the job that made the run, live while it runs (the lines come as the job writes
 * them) and the kept one afterwards, both from `jobs.logTail`. Nothing is fetched until it is opened. A run without a job has none.
 */
export function RunLog({
	jobId,
	label,
}: {
	jobId: string | null;
	/** The run in words (its time), for the button's name. */
	label: string;
}) {
	const [open, setOpen] = useState(false);
	if (!jobId) return null;
	return (
		// a click in the log must not open the item the row belongs to
		// biome-ignore lint/a11y/noStaticElementInteractions: only keeps the click away from the row around it
		<div
			className="bk-runlog"
			data-testid="bk-runlog"
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => event.stopPropagation()}
		>
			<Button
				variant="ghost"
				size="sm"
				icon="file-text"
				aria-expanded={open}
				aria-label={`${open ? "Hide" : "Show"} log of the backup of ${label}`}
				onClick={() => setOpen((v) => !v)}
			>
				{open ? "Hide log" : "Show log"}
			</Button>
			{open ? (
				<JobLog
					jobId={jobId}
					title="Backup log"
					height={260}
					showError={false}
					goneText={LOG_GONE}
				/>
			) : null}
		</div>
	);
}
