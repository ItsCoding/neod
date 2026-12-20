import type { Deployment, StackDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import {
	deploymentsHref,
	formatDuration,
	formatWhen,
} from "@/features/docker/format";
import {
	DEPLOYMENTS_MAX,
	DEPLOYMENTS_PAGE,
	deploymentsKey,
	revisionsKey,
	useDeployments,
	useRevisions,
} from "@/features/docker/queries";
import { DeploymentLog } from "@/features/docker/stack/DeploymentLog";
import {
	entryTitle,
	kindText,
	StateBadge,
} from "@/features/docker/stack/deployment-text";
import { FilesChangeList } from "@/features/docker/stack/FilesChangeList";
import { messageOf } from "@/features/docker/useStacks";
import { useWideLayout } from "@/features/native/app-host";
import { useHostInfo } from "@/lib/host";

function Row({
	stack,
	entry,
	selected,
	timeZone,
}: {
	stack: string;
	entry: Deployment;
	selected: boolean;
	timeZone?: string;
}) {
	return (
		<li>
			<NavLink
				href={deploymentsHref(stack, entry.jobId)}
				className="dkr-dep-row"
				aria-current={selected ? "true" : undefined}
			>
				<span className="dkr-dep-rev mono">
					{entry.rev !== null ? `r${entry.rev}` : "·"}
				</span>
				<span className="dkr-dep-main">
					<b>{kindText(entry)}</b>
					<span className="dkr-dep-sub">
						{formatWhen(entry.startedAt, Date.now(), timeZone)}
						{" · "}
						{entry.state === "running"
							? "running"
							: formatDuration(entry.durationMs)}
						{entry.commit ? (
							<>
								{" · "}
								<span className="mono">{entry.commit.slice(0, 8)}</span>
							</>
						) : null}
					</span>
				</span>
				<StateBadge state={entry.state} />
			</NavLink>
		</li>
	);
}

/**
 * The stored history of the stack's deploys and actions (start, stop, restart, take down), newest first, with the log
 * of the selected one. A running entry streams; the log of a finished one is read from the host, so it is still there
 * after the dialog was closed or neo restarted. `jobId` is the entry named in the address.
 */
export function DeploymentsTab({
	stack,
	jobId,
}: {
	stack: StackDetail;
	jobId?: string;
}) {
	const timeZone = useHostInfo().data?.timeZone;
	const wide = useWideLayout();
	const queryClient = useQueryClient();
	const [limit, setLimit] = useState(DEPLOYMENTS_PAGE);
	const list = useDeployments(stack.name, limit);
	const entries = list.data ?? [];
	// The revisions carry what each deploy did to the stack's files (a pruned or missing one shows nothing).
	const revisions = useRevisions(stack.name);

	// A deploy or action that starts or ends elsewhere changes the stack's busy flag or last deploy: read the list again.
	const busyJob = stack.busy?.jobId ?? null;
	const last = stack.lastDeploy;
	// biome-ignore lint/correctness/useExhaustiveDependencies: these values only signal that something changed
	useEffect(() => {
		void queryClient.invalidateQueries({
			queryKey: deploymentsKey(stack.name),
		});
		void queryClient.invalidateQueries({
			queryKey: revisionsKey(stack.name),
		});
	}, [queryClient, stack.name, busyJob, last?.rev, last?.result]);

	// Wide: the live entry, else the newest, when the address names none. Narrow: the list first.
	const fallback = entries.find((e) => e.jobId === busyJob) ?? entries[0];
	const wanted = jobId ?? (wide ? fallback?.jobId : undefined);
	const selected = entries.find((e) => e.jobId === wanted);
	const selectedRevision =
		selected?.rev == null
			? undefined
			: revisions.data?.find((r) => r.rev === selected.rev);
	// Retention can keep more than one page: the list grows when it was cut off, and an address that is still not in it
	// is really gone.
	const truncated = entries.length >= limit && limit < DEPLOYMENTS_MAX;
	const missing = jobId !== undefined && list.data !== undefined && !selected;
	const stale = missing && !truncated;
	useEffect(() => {
		if (missing && truncated) setLimit(DEPLOYMENTS_MAX);
	}, [missing, truncated]);

	if (list.isError) {
		return (
			<Banner
				kind="error"
				title="Could not load the deployments"
				action={
					<Button size="sm" onClick={() => void list.refetch()}>
						Try again
					</Button>
				}
			>
				{messageOf(list.error, "Try again in a moment.")}
			</Banner>
		);
	}
	if (list.data === undefined) {
		return <Skeleton kind="rows" lines={4} />;
	}
	if (entries.length === 0) {
		return (
			<Card>
				<Empty
					icon="rocket"
					title="No deployments yet"
					text="Every deploy, redeploy, start, stop and restart of this stack is listed here with its log, once it has run."
				/>
			</Card>
		);
	}

	const showList = wide || jobId === undefined || stale;
	return (
		<div className={`dkr-dep${wide ? "" : " is-narrow"}`}>
			{showList ? (
				<nav className="dkr-dep-list" aria-label="Deployments">
					<ol>
						{entries.map((entry) => (
							<Row
								key={entry.jobId}
								stack={stack.name}
								entry={entry}
								selected={entry.jobId === selected?.jobId}
								timeZone={timeZone}
							/>
						))}
					</ol>
					{truncated ? (
						<Button
							size="sm"
							variant="ghost"
							onClick={() => setLimit(DEPLOYMENTS_MAX)}
						>
							Show older deployments
						</Button>
					) : null}
				</nav>
			) : null}
			{selected ? (
				<div className="dkr-dep-detail">
					{wide ? null : (
						<Button size="sm" variant="ghost" icon="arrow-left" asChild>
							<NavLink href={deploymentsHref(stack.name)}>
								All deployments
							</NavLink>
						</Button>
					)}
					{selectedRevision ? (
						<FilesChangeList name={stack.name} revision={selectedRevision} />
					) : null}
					<DeploymentLog
						key={selected.jobId}
						stack={stack.name}
						entry={selected}
						timeZone={timeZone}
						title={entryTitle(selected)}
					/>
				</div>
			) : stale ? (
				<Banner kind="warn" title="This deployment is not in the history">
					Its log is not kept any more (a stack keeps its newest 50 deployments
					and everything from the last 90 days), or the address is wrong.
				</Banner>
			) : null}
		</div>
	);
}
