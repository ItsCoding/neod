import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
	FullAccessOnly,
	useJobRefusal,
} from "@/features/access/FullAccessOnly";
import { messageOf } from "@/features/machines/detail/queries";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";

/** The download of a ready system: how far it is, a way to stop it, and why it failed. Nothing once it is through. */
export function ReadyDownload({
	jobId,
	label,
	onEnd,
}: {
	jobId: string;
	/** The system, for the words of a failure. */
	label: string;
	onEnd: () => void;
}) {
	const { job, linkError } = useWatchJob(jobId, { onDone: onEnd });
	const refused = useJobRefusal("iso.download");
	const [error, setError] = useState<string | null>(null);
	if (job?.state === "succeeded" || job?.state === "cancelled") return null;
	if (job?.state === "failed" || job?.state === "interrupted")
		return (
			<Banner kind="error" title={`${label} was not downloaded`}>
				{job.message || "The download did not finish."}
			</Banner>
		);
	return (
		<div className="stack-8">
			<Progress
				value={job?.progress ?? 0}
				max={100}
				indeterminate={job?.progress == null}
				label={
					job?.steps.find((s) => s.state === "running")?.label ?? "Downloading"
				}
				right={job?.message ?? ""}
				ariaLabel={`Download of ${label}`}
			/>
			{linkError ? <p className="dim t12">{linkError}</p> : null}
			{error ? <Banner kind="error">{error}</Banner> : null}
			{refused ? (
				<FullAccessOnly>{refused}</FullAccessOnly>
			) : (
				<div>
					<Button
						size="sm"
						variant="ghost"
						onClick={() =>
							void trpcClient.jobs.cancel
								.mutate({ id: jobId })
								.catch((failure) =>
									setError(
										messageOf(failure, "The download could not be stopped."),
									),
								)
						}
					>
						Cancel download
					</Button>
				</div>
			)}
		</div>
	);
}
