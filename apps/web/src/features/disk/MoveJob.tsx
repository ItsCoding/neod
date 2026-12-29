import type { JobView } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Progress } from "@/components/ui/progress";

/** How far a move to another disk is: the step it is at, and what it says. */
export function MoveProgress({ job }: { job: JobView | null }) {
	return (
		<Progress
			value={job?.progress ?? 0}
			max={100}
			indeterminate={job?.progress == null}
			label={job?.steps.find((s) => s.state === "running")?.label ?? "Working"}
			right={job?.message ?? ""}
		/>
	);
}

/** A move that ended without success. `title` says what was not moved. */
export function MoveFailed({ job, title }: { job: JobView; title: string }) {
	return (
		<Banner
			kind="error"
			title={job.state === "cancelled" ? "The move was stopped" : title}
		>
			{job.message || "The move did not finish."}
		</Banner>
	);
}
