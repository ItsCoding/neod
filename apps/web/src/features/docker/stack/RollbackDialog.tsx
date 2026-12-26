import { BOX_TEXT, isLocalImageRef, type Revision } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { BoxNote } from "@/components/BoxNote";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { FullAccessOnly, useViewLevel } from "@/features/access/FullAccessOnly";
import { formatWhen, stackHref } from "@/features/docker/format";
import {
	isJobFailure,
	JobErrorText,
	JobLog,
	useJob,
	waitsForApproval,
} from "@/features/docker/JobLog";
import {
	composeKey,
	filesStatusKey,
	revisionsKey,
	stackDetailKey,
	stacksKey,
	volumePlacesKey,
	volumesKey,
} from "@/features/docker/queries";
import { DeployWaiting } from "@/features/docker/stack/Approval";
import { DiffView } from "@/features/docker/stack/DiffView";
import { FilesPlan } from "@/features/docker/stack/FilesPlan";
import { BoxLost, useStackFar } from "@/features/docker/stack-box";
import { messageOf, useShownStackId } from "@/features/docker/useStacks";
import { diffLines, diffStat, hunks } from "@/features/docker/yaml-tools";
import { trpcClient } from "@/lib/trpc";

/** Redeploys an earlier revision of the compose file (volumes and secrets are not rolled back). */
export function RollbackDialog({
	name,
	revision,
	timeZone,
	onClose,
}: {
	name: string;
	revision: Revision;
	timeZone?: string;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const far = useStackFar(name);
	const shownId = useShownStackId(name, true);
	const label = far ? `${name} on ${far.name}` : name;
	const [jobId, setJobId] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const { job } = useJob(jobId);
	const failed = isJobFailure(job);
	// a job that stopped for the owner ends well, and rolled nothing back
	const waiting = waitsForApproval(job);
	const done = job?.state === "succeeded" && !waiting;
	const running = jobId !== null && !done && !failed && !waiting;
	const lost = running && far?.away !== undefined;

	// the compose texts take full access, like the rollback itself
	const withheld = useViewLevel("docker");
	const old = useQuery({
		queryKey: ["docker", "revision-compose", name, revision.rev],
		queryFn: () =>
			trpcClient.stacks.revisionCompose.query({ name, rev: revision.rev }),
		enabled: !withheld,
	});
	const current = useQuery({
		queryKey: composeKey(name),
		queryFn: () => trpcClient.stacks.compose.get.query({ name }),
		enabled: !withheld,
	});
	const ops =
		old.data && current.data ? diffLines(current.data.text, old.data.text) : [];
	const stat = diffStat(ops);
	// M-8: a local image has no digest to pin, so a rollback starts whatever `:latest` is now
	const localImages = [
		...new Set(
			revision.images.map((i) => i.image).filter((ref) => isLocalImageRef(ref)),
		),
	];

	const start = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const result = await trpcClient.stacks.rollback.mutate({
				name,
				...shownId(),
				rev: revision.rev,
				opId: crypto.randomUUID(),
			});
			setJobId(result.jobId);
		} catch (cause) {
			setError(messageOf(cause, "The rollback could not be started."));
		} finally {
			setBusy(false);
		}
	};
	if (done) {
		for (const key of [
			stacksKey,
			stackDetailKey(name),
			revisionsKey(name),
			composeKey(name),
			filesStatusKey(name),
			volumesKey,
			volumePlacesKey,
		])
			void queryClient.invalidateQueries({ queryKey: key });
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && (!running || lost) && onClose()}
			title={`Roll back to r${revision.rev}`}
			subtitle={revision.message}
			icon="undo"
			size="lg"
			persistent={running && !lost}
			footer={
				done || failed || waiting ? (
					<>
						<Button onClick={onClose}>Close</Button>
						{done ? (
							<Button variant="primary" icon="file-text" asChild>
								<NavLink href={stackHref(name, "logs")} onFollow={onClose}>
									View logs
								</NavLink>
							</Button>
						) : null}
					</>
				) : (
					<>
						<Button onClick={onClose} disabled={running && !lost}>
							{lost ? "Close" : "Cancel"}
						</Button>
						<Button
							variant="primary"
							icon="undo"
							loading={busy || running}
							disabled={busy || running}
							disabledReason={jobId ? undefined : far?.away}
							onClick={() => void start()}
						>
							Roll back and deploy
						</Button>
					</>
				)
			}
		>
			<div className="stack-16">
				{waiting ? (
					<DeployWaiting
						name={name}
						onStarted={(approved) => setJobId(approved.jobId)}
					/>
				) : null}
				{lost && far && jobId ? <BoxLost box={far.name} jobId={jobId} /> : null}
				{jobId ? (
					<JobLog
						jobId={jobId}
						title={`Rollback log · ${label}`}
						height={280}
						job={job}
						showError={false}
					/>
				) : (
					<>
						<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
							Redeploy <b>{name}</b>
							{far ? ` on ${far.name}` : ""} as it was in revision{" "}
							<b className="mono">r{revision.rev}</b> (
							{formatWhen(revision.at, Date.now(), timeZone)}
							{revision.commit ? (
								<>
									, commit <span className="mono">{revision.commit}</span>
								</>
							) : null}
							). Volumes and secrets are not rolled back.
						</p>
						{withheld ? (
							<FullAccessOnly>
								The changes to the compose file are shown only with full access.
							</FullAccessOnly>
						) : old.data && current.data ? (
							stat.add + stat.del ? (
								<>
									<div className="dkr-diffcap">
										<b>Changes</b>
										<span className="ok-t">+{stat.add}</span>
										<span className="bad-t">−{stat.del}</span>
									</div>
									<DiffView hunks={hunks(ops, 1)} />
								</>
							) : (
								<Banner kind="info" title="Same compose file">
									Only the application code or an image digest differs. neod
									runs the deployment of that revision again.
								</Banner>
							)
						) : old.isError ? (
							<Banner kind="error" title="Could not read that revision">
								{messageOf(old.error)}
							</Banner>
						) : (
							<p className="dim">Reading the revision…</p>
						)}
						{localImages.length > 0 ? (
							<Banner kind="info" title="Images built here are not rolled back">
								{`${localImages.join(", ")} ${localImages.length === 1 ? "has" : "have"} no digest, so the rollback starts the current build of ${localImages.length === 1 ? "it" : "them"}, not the one that ran in r${revision.rev}. Use another build of the image project first if you need that one.`}
							</Banner>
						) : null}
						{far ? (
							<BoxNote>{BOX_TEXT.restorePlan(far.name)}</BoxNote>
						) : (
							<FilesPlan name={name} rev={revision.rev} />
						)}
					</>
				)}
				{failed ? (
					<Banner kind="error" title="The rollback did not finish">
						<JobErrorText
							message={job?.message}
							fallback="The job stopped early."
						/>
					</Banner>
				) : null}
				{done ? (
					<Banner kind="success" title={`${label} is running r${revision.rev}`}>
						The deploy of that revision finished.
					</Banner>
				) : null}
				{error ? (
					<Banner kind="error" title="Could not roll back">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
