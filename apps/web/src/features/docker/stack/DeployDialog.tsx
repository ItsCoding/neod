import type { RiskCode } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty } from "@/components/ui/empty";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { deploymentsHref, stackHref } from "@/features/docker/format";
import {
	isJobFailure,
	JobErrorText,
	JobLog,
	useJob,
	waitsForApproval,
} from "@/features/docker/JobLog";
import {
	composeKey,
	deploymentsKey,
	refreshVolumes,
	revisionsKey,
	stackDetailKey,
	stacksKey,
} from "@/features/docker/queries";
import { allAcknowledged, RiskAck } from "@/features/docker/RiskAck";
import { errorsOf } from "@/features/docker/risk";
import { DeployWaiting } from "@/features/docker/stack/Approval";
import { BoxLost, useStackFar } from "@/features/docker/stack-box";
import {
	messageOf,
	useShownStackId,
	useStackDetail,
} from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";
import { isJobFinal } from "@/lib/use-watch-job";

export { composeKey };

/**
 * Deploys the stack's saved compose file: shows what is in it (services, images, risks that need a tick), starts the
 * deploy job and streams its log inside the dialog. Used by the header's Redeploy, the Compose tab's Deploy, the
 * Environment bar's "Redeploy now" and the stack menu.
 */
export function DeployDialog({
	name,
	open,
	onOpenChange,
	title: asked,
	intro = "neod re-reads the compose file, pulls images and recreates the containers that changed. Named volumes and bind mounts are kept.",
	cta = "Redeploy",
	message,
	plan,
	onDeployed,
}: {
	name: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title?: string;
	intro?: string;
	cta?: string;
	message?: string;
	/** What the deploy will touch (the Compose tab's per-service plan), shown above the summary. */
	plan?: ReactNode;
	onDeployed?: (rev: number) => void;
}) {
	const queryClient = useQueryClient();
	const far = useStackFar(name);
	const shownId = useShownStackId(name, open);
	const label = far ? `${name} on ${far.name}` : name;
	const title = asked ?? `Redeploy ${label}`;
	const retryAfterConfirm = useRetryAfterConfirm();
	const [acknowledged, setAcknowledged] = useState<RiskCode[]>([]);
	const [started, setStarted] = useState<{ jobId: string; rev: number } | null>(
		null,
	);
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);

	const compose = useQuery({
		queryKey: composeKey(name),
		queryFn: () => trpcClient.stacks.compose.get.query({ name }),
		enabled: open,
	});
	const text = compose.data?.text;
	// A git stack that never ran has an empty checkout: its compose file is first read inside the deploy job, which also
	// asks the owner for what needs approval. Nothing to check here, and nothing that could hold the deploy back.
	const empty = text === "";
	const detail = useStackDetail(empty ? name : "");
	const unfetched = empty && detail.data?.source === "git";
	const check = useQuery({
		queryKey: ["docker", "check", name, compose.data?.sha256],
		queryFn: () =>
			// `compose.validate` is a mutation on the wire (it runs `compose config`), used here as a read.
			trpcClient.stacks.compose.validate.mutate({ name, text: text ?? "" }),
		enabled:
			open && text !== undefined && !(empty && (detail.isLoading || unfetched)),
	});
	const { job, linkError } = useJob(started?.jobId ?? null);
	const running = started !== null && !isJobFinal(job);
	const waiting = waitsForApproval(job);
	const succeeded = job?.state === "succeeded" && !waiting;
	const failed = isJobFailure(job);
	// the job goes on on a box that cannot be heard: the dialog may then be left
	const lost = running && far?.away !== undefined;
	const errors = errorsOf(check.data?.issues ?? []);
	// what was allowed before needs no tick: a code is asked for when something under it is new
	const allowed = check.data?.allowed ?? [];
	const keys = check.data?.riskKeys ?? [];
	const newKeys = keys.filter((key) => !allowed.includes(key));
	const risks = (check.data?.risks ?? []).filter((code) => {
		const under = (key: string) => key.startsWith(`${code}|`);
		return newKeys.some(under) || !keys.some(under);
	});
	const ready =
		unfetched ||
		(check.data !== undefined &&
			errors.length === 0 &&
			allAcknowledged(risks, acknowledged));

	const refresh = () => {
		refreshVolumes(queryClient);
		void queryClient.invalidateQueries({ queryKey: stacksKey });
		void queryClient.invalidateQueries({ queryKey: stackDetailKey(name) });
		void queryClient.invalidateQueries({ queryKey: revisionsKey(name) });
		void queryClient.invalidateQueries({ queryKey: deploymentsKey(name) });
		void queryClient.invalidateQueries({ queryKey: composeKey(name) });
	};

	const start = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const opId = crypto.randomUUID();
			const result = await retryAfterConfirm(() =>
				trpcClient.stacks.deploy.mutate({
					name,
					...shownId(),
					opId,
					acknowledge: acknowledged.filter((code) => risks.includes(code)),
					// what was shown with the ticks: anything new since then waits for approval
					shown: newKeys,
					...(message ? { message } : {}),
				}),
			);
			setStarted(result);
			refresh();
		} catch (cause) {
			setError(messageOf(cause, "The deploy could not be started."));
		} finally {
			setBusy(false);
		}
	};

	// The job ended: refresh once per job, and tell the caller only when something was deployed.
	const [announced, setAnnounced] = useState<string>();
	if ((succeeded || waiting) && started && announced !== started.jobId) {
		setAnnounced(started.jobId);
		refresh();
		if (succeeded) onDeployed?.(started.rev);
	}

	const services = check.data?.services ?? [];
	const images = [
		...new Set(services.map((s) => s.image).filter((i): i is string => !!i)),
	];

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (running && !lost) return;
				onOpenChange(next);
			}}
			title={started ? `${title} · r${started.rev}` : title}
			subtitle={label}
			icon="rocket"
			size="lg"
			persistent={running && !lost}
			footer={
				started ? (
					succeeded || failed || waiting ? (
						<>
							<Button onClick={() => onOpenChange(false)}>Close</Button>
							<Button icon="rocket" asChild>
								<NavLink
									href={deploymentsHref(name, started.jobId)}
									onFollow={() => onOpenChange(false)}
								>
									Open in Deployments
								</NavLink>
							</Button>
							{succeeded ? (
								<Button variant="primary" icon="file-text" asChild>
									<NavLink
										href={stackHref(name, "logs")}
										onFollow={() => onOpenChange(false)}
									>
										View logs
									</NavLink>
								</Button>
							) : null}
						</>
					) : lost ? (
						<Button onClick={() => onOpenChange(false)}>Close</Button>
					) : (
						<Button variant="primary" disabled loading>
							Deploying…
						</Button>
					)
				) : (
					<>
						<Button onClick={() => onOpenChange(false)}>Cancel</Button>
						<Button
							variant="primary"
							icon="rocket"
							disabled={!ready || busy}
							disabledReason={far?.away}
							loading={busy}
							onClick={() => void start()}
						>
							{cta}
						</Button>
					</>
				)
			}
		>
			{started ? (
				<div className="stack-12">
					{waiting ? (
						<DeployWaiting
							name={name}
							onStarted={(approved) => {
								setStarted(approved);
								refresh();
							}}
						/>
					) : null}
					{lost && far ? (
						<BoxLost box={far.name} jobId={started.jobId} />
					) : null}
					<JobLog
						jobId={started.jobId}
						title={`Deploy log · ${label}`}
						height={300}
						job={job}
						showError={false}
					/>
					{failed ? (
						<Banner kind="error" title="The deploy did not finish">
							<JobErrorText
								message={job?.message}
								fallback="The job stopped before the stack was ready."
							/>
						</Banner>
					) : null}
					{succeeded ? (
						<Banner
							kind="success"
							title={
								far
									? `Deployed as r${started.rev} on ${far.name}`
									: `Deployed as r${started.rev}`
							}
						>
							The containers were recreated and passed their checks.
							{far ? " It is not backed up yet." : ""}
						</Banner>
					) : null}
					{linkError ? <Banner kind="warn">{linkError}</Banner> : null}
				</div>
			) : (
				<div className="stack-16">
					<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
						{intro}
					</p>
					{unfetched ? (
						<Banner kind="info" title="Not fetched yet">
							Nothing of the repository is on this server yet: neod fetches it
							and checks the compose file when the deploy runs. What needs your
							approval waits for you.
						</Banner>
					) : compose.isError || check.isError ? (
						<Banner kind="error" title="Could not read the compose file">
							{messageOf(compose.error ?? check.error)}
						</Banner>
					) : check.data === undefined ? (
						<p className="dim">Checking the compose file…</p>
					) : (
						<>
							{plan}
							<div className="dkr-box">
								<div>
									<span>Services</span>
									<b>
										{services.length} ·{" "}
										{services.map((s) => s.name).join(", ") || "none"}
									</b>
								</div>
								<div>
									<span>Images</span>
									<b>
										{images.length
											? images.join(", ")
											: "built from the project folder"}
									</b>
								</div>
								<div>
									<span>Volumes</span>
									<b>kept</b>
								</div>
							</div>
							{errors.length ? (
								<Banner kind="error" title="Fix the compose file first">
									{errors[0]?.line ? `Line ${errors[0].line}: ` : ""}
									{errors[0]?.message}
								</Banner>
							) : null}
							<RiskAck
								box={far?.name}
								risks={risks}
								details={newKeys}
								allowed={allowed}
								acknowledged={acknowledged}
								onChange={setAcknowledged}
							/>
							{services.length === 0 && errors.length === 0 ? (
								<Empty icon="container" title="No services in this file" />
							) : null}
						</>
					)}
					{error ? (
						<Banner kind="error" title="Could not start the deploy">
							{error}
						</Banner>
					) : null}
				</div>
			)}
		</Dialog>
	);
}
