import type { ChangelogGroups } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useJob } from "@/features/docker/JobLog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { RunLog } from "../RunLog";
import { estimateText, modelLabel } from "./labels";
import {
	changelogGroupsKey,
	changelogReportsKey,
	changelogStatusKey,
	useEstimate,
} from "./queries";

/**
 * Starts a changelog run: first the estimate (the text is collected, nothing is called), then the owner's go, then the live log
 * of the job. It is used for "Run now" (every group without a report), "What could break?" (one group) and "Run again" (one
 * group, forced). A run costs money, so the cost comes before the button.
 */
export function RunNowDialog({
	groups,
	title = "Run the changelog check now?",
	onClose,
	onShow,
}: {
	groups: ChangelogGroups;
	title?: string;
	onClose: () => void;
	/** The run is over: show this report (the first one it made), or none. */
	onShow: (reportId: string | null) => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [jobId, setJobId] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const estimate = useEstimate(groups, jobId === null);
	const { job } = useJob(jobId);
	const ended =
		job !== null &&
		["succeeded", "failed", "cancelled", "interrupted"].includes(job.state);
	const refreshed = useRef(false);
	useEffect(() => {
		if (!ended || refreshed.current) return;
		refreshed.current = true;
		for (const key of [
			changelogReportsKey,
			changelogGroupsKey,
			changelogStatusKey,
		])
			void queryClient.invalidateQueries({ queryKey: key });
	}, [ended, queryClient]);

	async function start() {
		setBusy(true);
		setError(undefined);
		try {
			const started = await retryAfterConfirm(() =>
				trpcClient.maintenance.changelogs.run.mutate({ groups }),
			);
			setJobId(started.id);
			void queryClient.invalidateQueries({ queryKey: changelogStatusKey });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	}

	const data = estimate.data;
	const nothing = data !== undefined && data.groups === 0;
	const firstReport =
		job?.result && Array.isArray(job.result.reports)
			? ((job.result.reports as unknown[])[0] as string | undefined)
			: undefined;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={title}
			subtitle={
				jobId === null
					? "A model call with web search reads the release notes"
					: ended
						? job?.state === "succeeded"
							? "Done"
							: "The run did not finish"
						: "Reading the release notes…"
			}
			icon="file-text"
			size="lg"
			footer={
				jobId === null ? (
					<>
						<Button onClick={onClose} disabled={busy}>
							Cancel
						</Button>
						<Button
							variant="primary"
							loading={busy}
							disabled={busy || !data || nothing}
							onClick={() => void start()}
						>
							Run
						</Button>
					</>
				) : ended && job?.state === "succeeded" ? (
					<>
						<Button onClick={onClose}>Close</Button>
						<Button
							variant="primary"
							onClick={() => onShow(firstReport ?? null)}
						>
							{firstReport ? "Show the report" : "Show the reports"}
						</Button>
					</>
				) : (
					<Button onClick={onClose}>
						{ended ? "Close" : "Close; it keeps running"}
					</Button>
				)
			}
		>
			<div className="stack-16">
				{jobId === null ? (
					<>
						{estimate.isError ? (
							<Banner kind="error" title="Could not work out the cost">
								{errorText(estimate.error)}
							</Banner>
						) : !data ? (
							<p className="help" role="status">
								Collecting the changelogs…
							</p>
						) : nothing ? (
							<p>Every group of waiting updates has a report already.</p>
						) : (
							<>
								<p data-testid="mx-estimate">
									{estimateText(data.micros)} with {modelLabel(data.model)} ·{" "}
									{data.groups} update group{data.groups === 1 ? "" : "s"}
								</p>
								<p className="help">
									{data.withoutModel > 0
										? `${data.withoutModel} of them changed only by digest and need no model call. `
										: ""}
									The model may search the web up to 3 times and fetch up to 5
									pages per group. The cost is counted with the Assistant's.
								</p>
							</>
						)}
						{error ? (
							<Banner kind="error" title="The run did not start">
								{error}
							</Banner>
						) : null}
					</>
				) : (
					<>
						<RunLog
							source={{
								kind: "job",
								id: jobId,
								title: "Reading the changelogs",
							}}
						/>
						{ended && job?.state !== "succeeded" ? (
							<Banner kind="error" title="The run did not finish">
								{job?.message || "It stopped before its end."}
							</Banner>
						) : null}
					</>
				)}
			</div>
		</Dialog>
	);
}
