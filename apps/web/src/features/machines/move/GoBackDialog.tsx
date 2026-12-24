import type { BoxView } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useMachines, usePower } from "@/features/machines/useMachines";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { isJobFinal, useWatchJob } from "@/lib/use-watch-job";
import { JobSteps, StepStatus } from "./JobSteps";
import { useOriginals } from "./queries";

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
	const power = usePower();
	const { machines } = useMachines();
	const originals = useOriginals(true);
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
	const restarted = job?.state === "interrupted";
	// A job that did not succeed does not say where the machine is: the machines and originals do.
	const original = originals.data?.find((o) => o.name === name);
	// The moved machine was deleted meanwhile: there is no copy to delete or to shut down. Asked by UUID, as the server does: a copy
	// that was renamed outside the panel is still the one that going back deletes.
	const copyGone =
		original !== undefined &&
		machines.length > 0 &&
		!machines.some((m) => m.id === original.uuid && m.box === to);
	// Looked at before the button works: whether going back would be refused (in the server's words), and whether the copy holds state
	// the first box may have lost (after "keep the one on the other box"): neod keeps that, and says so.
	const only = useQuery({
		queryKey: ["machines", "onlyOnCopy", original?.uuid, "back"],
		queryFn: () =>
			trpcClient.machines.originalOnlyOnCopy.query({
				uuid: original?.uuid as string,
				back: true,
			}),
		enabled: jobId === null && original?.state === "kept",
		retry: false,
		gcTime: 0,
	});
	const onlyThere = (only.data?.kinds ?? [])
		.map((kind) => (kind === "tpm" ? "TPM state" : "UEFI variables"))
		.join(" and ");
	const refused = only.data?.noWayBack ?? null;
	const disks = only.data?.disks ?? [];
	const written = only.data?.written ?? false;
	const looking = originals.isPending || only.isLoading;
	const result = job?.result as {
		started?: boolean;
		kept?: string;
		stay?: boolean;
	} | null;
	const here = machines.find(
		(m) => m.name === name && m.box === from && !m.offline,
	);
	const lost = final && !done;
	const back = lost && originals.data !== undefined && !original && here;
	const stayed = lost && original?.state === "kept";
	const unsettled = lost && original !== undefined && original.state !== "kept";
	const leftOff = back && back.state === "stopped";
	const arrived = done || Boolean(back);
	const refetchOriginals = originals.refetch;
	useEffect(() => {
		if (!unsettled) return;
		const timer = setInterval(() => void refetchOriginals(), 2000);
		return () => clearInterval(timer);
	}, [unsettled, refetchOriginals]);
	const title =
		jobId === null
			? `Go back to ${fromName}?`
			: !final
				? `Going back to ${fromName}`
				: arrived
					? `${name} is on ${fromName} again`
					: stayed || !restarted
						? `${name} did not go back`
						: "neod was restarted while it went back";

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
			title={title}
			icon={arrived ? "check-circle" : "undo"}
			tone={arrived ? undefined : "bad"}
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
							disabledReason={
								looking
									? `neod is still looking at ${name} on both boxes`
									: refused
										? "It cannot go back now; the reason is above"
										: undefined
							}
							onClick={() => void goBack()}
						>
							{copyGone
								? "Bring the original back"
								: "Delete the copy and go back"}
						</Button>
					</>
				) : (
					<>
						<Button onClick={onClose}>Close</Button>
						{leftOff ? (
							<Button
								variant="primary"
								icon="play"
								onClick={() => void power(name, "start")}
							>
								Start {name}
							</Button>
						) : null}
					</>
				)
			}
		>
			<div className="mch-mv">
				{jobId === null ? null : (
					<StepStatus job={job} ended={final ? title : ""} />
				)}
				{jobId === null ? (
					<>
						<Banner
							kind="warn"
							title="Everything written since the move is lost"
						>
							{copyGone
								? `${name} is not on ${toName} any more. This brings the original on ${fromName} back, as it was when you moved it.`
								: `This deletes the copy of ${name} on ${toName} and brings the original on ${fromName} back, as it was when you moved it. If ${name} runs now, it is shut down first and the original is started.`}
							{copyGone && disks.length > 0
								? ` It also deletes what is left of the copy on ${toName}${written ? ", which was written since the move" : ""}: ${disks.join(", ")}. To keep it, use "Settle this move" on Home instead.`
								: ""}
							{!copyGone && written
								? " The copy was written to since the move."
								: ""}
						</Banner>
						{refused ? (
							<Banner kind="error" title={`${name} cannot go back now`}>
								{refused}
							</Banner>
						) : onlyThere && !copyGone ? (
							<Banner kind="warn">
								{toName} has {onlyThere} of {name} that {fromName} may not have.
								neod does not delete it: it stays on {toName}, and neod says
								where when {name} is back. Without it, {name} on {fromName} may
								not start as before, or may ask for a disk recovery key.
							</Banner>
						) : only.isError ? (
							<Banner kind="warn">
								neod could not look whether {fromName} still has the UEFI and
								TPM files of {name}. It looks again before it deletes anything,
								and stops when they are missing there.
							</Banner>
						) : null}
					</>
				) : (
					<>
						{done ? (
							<>
								<p>
									{result?.started
										? `${name} is starting on ${fromName}.`
										: `${name} is switched off on ${fromName}.`}{" "}
									The copy on {toName} is gone.
								</p>
								{result?.stay ? (
									<p className="dim t12">
										Its UEFI and TPM files were not deleted: they stay on{" "}
										{toName} where they were. The job's log names the place.
									</p>
								) : result?.kept ? (
									<p className="dim t12">
										neod keeps its UEFI and TPM files on {toName}, in{" "}
										<code className="m">{result.kept}</code>.
									</p>
								) : null}
							</>
						) : back ? (
							<p>
								{restarted ? "neod was restarted while it went back. " : ""}
								{back.state === "running"
									? `${name} is running on ${fromName}.`
									: `${name} is switched off on ${fromName}. Start it when you want it.`}{" "}
								The copy on {toName} is gone.
							</p>
						) : restarted ? (
							<Banner kind="warn" title="neod was restarted while it went back">
								{stayed
									? `${name} did not go back, and the original on ${fromName} is kept. Home says what neod sees now and what you can do.`
									: "neod is finishing this or taking it back. Home says so if neod cannot."}
							</Banner>
						) : final && job?.message ? (
							<Banner kind="error" title="Why">
								{job.message}
							</Banner>
						) : null}
						{restarted ? null : (
							<JobSteps
								job={job}
								names={{ name, from: fromName, to: toName }}
							/>
						)}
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
