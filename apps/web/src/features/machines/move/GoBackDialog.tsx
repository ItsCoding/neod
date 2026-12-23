import type { BoxView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { isJobFinal, useWatchJob } from "@/lib/use-watch-job";
import { JobSteps } from "./JobSteps";

/**
 * Going back to the box a machine came from: what is lost is said first, the action asks for the password, and a refusal of the server
 * is shown in its own words. Then the job, and where the machine is.
 */
export function GoBackDialog({
	name,
	from,
	to,
	jobId: running,
	boxes,
	onClose,
}: {
	name: string;
	/** The box the original is on. */
	from: string;
	/** The box the machine runs on now. */
	to: string;
	jobId?: string;
	boxes: ReadonlyMap<string, BoxView>;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [jobId, setJobId] = useState(running ?? null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const { job, linkError } = useWatchJob(jobId, {
		invalidate: [["machines"]],
	});
	const fromName = boxes.get(from)?.name ?? "its box";
	const toName = boxes.get(to)?.name ?? "the other box";

	async function goBack() {
		setBusy(true);
		setError(undefined);
		try {
			const started = await retryAfterConfirm(() =>
				trpcClient.machines.moveBack.mutate({
					name,
					opId: crypto.randomUUID(),
				}),
			);
			setJobId(started.jobId);
			void queryClient.invalidateQueries({ queryKey: ["machines"] });
		} catch (cause) {
			if (!isConfirmCancelled(cause))
				setError(errorText(cause, "Going back did not start."));
		} finally {
			setBusy(false);
		}
	}

	const final = isJobFinal(job);
	const done = job?.state === "succeeded";
	const title =
		jobId === null
			? `Go back to ${fromName}?`
			: !final
				? `Going back to ${fromName}`
				: done
					? `${name} is on ${fromName} again`
					: `${name} did not go back`;

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
			title={title}
			icon={done ? "check-circle" : "undo"}
			tone={done ? undefined : "bad"}
			size="sm"
			footer={
				jobId === null ? (
					<>
						<Button onClick={onClose} disabled={busy}>
							Cancel
						</Button>
						<Button
							variant="danger"
							solid
							loading={busy}
							onClick={() => void goBack()}
						>
							Delete the copy and go back
						</Button>
					</>
				) : (
					<Button onClick={onClose}>Close</Button>
				)
			}
		>
			<div className="mch-mv">
				{jobId === null ? (
					<>
						<Banner
							kind="warn"
							title="Everything written since the move is lost"
						>
							This deletes the copy of {name} on {toName} and brings the
							original on {fromName} back, as it was when you moved it. If{" "}
							{name} runs now, it is shut down first and the original is
							started.
						</Banner>
					</>
				) : (
					<>
						{done ? (
							<p>
								{(job?.result as { started?: boolean } | null)?.started
									? `${name} is starting on ${fromName}.`
									: `${name} is switched off on ${fromName}.`}{" "}
								The copy on {toName} is gone.
							</p>
						) : final && job?.message ? (
							<Banner kind="error" title="Why">
								{job.message}
							</Banner>
						) : null}
						<JobSteps job={job} names={{ name, from: fromName, to: toName }} />
						{linkError ? <Banner kind="warn">{linkError}</Banner> : null}
					</>
				)}
				{error ? (
					<Banner kind="error" title="Not done">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
