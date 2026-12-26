import type { RiskCode, StackDetail } from "@neo/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { stackHref } from "@/features/docker/format";
import { isJobFailure, JobLog, useJob } from "@/features/docker/JobLog";
import {
	stackDetailKey,
	stacksKey,
	volumePlacesKey,
	volumesKey,
} from "@/features/docker/queries";
import {
	AllowedList,
	allAcknowledged,
	RiskAck,
	riskLine,
} from "@/features/docker/RiskAck";
import { RISK_TEXT } from "@/features/docker/risk";
import { useStackFar } from "@/features/docker/stack-box";
import { messageOf, useStackDetail } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

/** The deploy an approval started: what the place that showed the banner follows next. */
export type Approved = { jobId: string; rev: number };

/**
 * The one dialog that approves. What the owner looks at is frozen when it opens (token, flags, details): a refetch that
 * brings a newer revision must not send the ticks given for the older one.
 */
function ApprovalDialog({
	name,
	current,
	shown,
	onClose,
	onStarted,
}: {
	name: string;
	/** What waits now, which may not be what is shown any more. */
	current: StackDetail["approval"];
	shown: NonNullable<StackDetail["approval"]>;
	onClose: () => void;
	onStarted?: (approved: Approved) => void;
}) {
	const [acknowledged, setAcknowledged] = useState<RiskCode[]>([]);
	const [jobId, setJobId] = useState<string | null>(null);
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const replaced = current?.token !== shown.token;
	const far = useStackFar(name);
	const label = far ? `${name} on ${far.name}` : name;
	const { job } = useJob(jobId, {
		invalidate: [volumesKey, volumePlacesKey],
	});
	const approve = useMutation({
		mutationFn: () => {
			const opId = crypto.randomUUID();
			return retryAfterConfirm(() =>
				trpcClient.stacks.approve.mutate({
					name,
					opId,
					acknowledge: acknowledged,
					// The revision the owner looked at: a newer one that replaced it is refused by the server.
					token: shown.token,
				}),
			);
		},
		onSuccess: (result) => {
			void queryClient.invalidateQueries({ queryKey: stacksKey });
			void queryClient.invalidateQueries({ queryKey: stackDetailKey(name) });
			if (onStarted) {
				// the place this was opened from follows the deploy itself
				onStarted(result);
				onClose();
			} else setJobId(result.jobId);
		},
	});
	const failed = isJobFailure(job);
	return (
		<Dialog
			open
			onOpenChange={(next) => {
				if (jobId && job?.state !== "succeeded" && !failed) return;
				if (!next) onClose();
			}}
			title={`Approve and deploy ${label}`}
			icon="shield-check"
			size="md"
			footer={
				jobId ? (
					<Button onClick={onClose}>Close</Button>
				) : (
					<>
						<Button onClick={onClose}>Cancel</Button>
						<Button
							variant="primary"
							icon="rocket"
							loading={approve.isPending}
							disabled={replaced || !allAcknowledged(shown.risks, acknowledged)}
							disabledReason={far?.away}
							onClick={() => approve.mutate()}
						>
							Approve and deploy
						</Button>
					</>
				)
			}
		>
			<div className="stack-16">
				{jobId ? (
					<JobLog
						jobId={jobId}
						title={`Deploy log · ${label}`}
						height={240}
						job={job}
					/>
				) : (
					<>
						<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
							This stack asks for the following. Tick each one to allow it.
						</p>
						{replaced ? (
							<Banner kind="warn" title="A newer revision is waiting">
								This one was replaced while you were looking at it. Close this
								window and review the new one.
							</Banner>
						) : null}
						{shown.details.length > 0 ? (
							<ul
								className="muted"
								style={{ fontSize: 12, margin: 0, overflowWrap: "anywhere" }}
							>
								{shown.details.map((d) => (
									<li key={d}>{riskLine(d)}</li>
								))}
							</ul>
						) : null}
						<RiskAck
							box={far?.name}
							risks={shown.risks}
							acknowledged={acknowledged}
							onChange={setAcknowledged}
						/>
						<AllowedList keys={shown.allowed ?? []} />
					</>
				)}
				{approve.isError ? (
					<Banner kind="error" title="Could not approve">
						{messageOf(approve.error)}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/**
 * A deploy added risks that were not approved: list them and let the owner approve and deploy. Shown on the stack's page
 * and wherever a deploy is followed. `onStarted` hands the approved deploy to the caller; without it the dialog shows
 * its log.
 */
export function ApprovalBanner({
	stack,
	onStarted,
}: {
	stack: StackDetail;
	onStarted?: (approved: Approved) => void;
}) {
	const [shown, setShown] = useState<StackDetail["approval"]>(null);
	const approval = stack.approval;
	return (
		<>
			{approval ? (
				<div className="mb12 dkr-ban">
					<Banner
						kind="warn"
						title="Needs your approval"
						action={
							// approving takes full access, like reading what the file asks for
							stack.withheld ? undefined : (
								<Button
									size="sm"
									variant="primary"
									onClick={() => setShown(approval)}
								>
									Review and deploy
								</Button>
							)
						}
					>
						{approval.commit
							? `Commit ${approval.commit.slice(0, 12)}`
							: "This stack"}{" "}
						asks for: {approval.risks.map((r) => RISK_TEXT[r].title).join(", ")}
						. neod did not deploy it.
						{approval.note ? ` ${approval.note}` : null}
						{stack.withheld
							? " What it names is shown only with full access."
							: null}
					</Banner>
				</div>
			) : null}
			{shown ? (
				<ApprovalDialog
					name={stack.name}
					current={approval}
					shown={shown}
					onClose={() => setShown(null)}
					onStarted={onStarted}
				/>
			) : null}
		</>
	);
}

/**
 * Under a deploy that stopped for the owner, away from the stack's page (the wizard, a dialog): the same banner, with the
 * stack read again because the job has only just set what waits.
 */
export function DeployWaiting({
	name,
	onStarted,
}: {
	name: string;
	onStarted: (approved: Approved) => void;
}) {
	const queryClient = useQueryClient();
	const detail = useStackDetail(name);
	useEffect(() => {
		void queryClient.invalidateQueries({ queryKey: stackDetailKey(name) });
	}, [queryClient, name]);
	if (detail.data)
		return <ApprovalBanner stack={detail.data} onStarted={onStarted} />;
	return detail.isError ? (
		<Banner
			kind="warn"
			title="Needs your approval"
			action={<NavLink href={stackHref(name)}>Open stack</NavLink>}
		>
			neod did not deploy it. Review it on the stack's page.
		</Banner>
	) : null;
}
