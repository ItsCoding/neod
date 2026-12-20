import type { AutoUpdateRunView, RunStep } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatDateTime } from "@/features/machines/format";
import { errorText, timeAgo } from "@/features/settings/format";
import { isConfirmRequired } from "@/lib/errors";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { RunLog } from "../RunLog";
import {
	HELD_LABEL,
	holdsKernel,
	KERNEL_NOTE,
	runBadge,
	STEP_BADGE,
	STEP_LABEL,
	safetyText,
} from "./labels";
import { autoUpdateKey, useAutoUpdateRun, useAutoUpdateRuns } from "./queries";

/** "12 s", "3 min", "1 h 5 min". */
function durationText(step: RunStep): string | null {
	if (step.endedAt === null) return null;
	const seconds = Math.max(
		0,
		Math.round((step.endedAt - step.startedAt) / 1000),
	);
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const rest = minutes % 60;
	return `${Math.floor(minutes / 60)} h${rest > 0 ? ` ${rest} min` : ""}`;
}

/** Does Home carry an attention item for this run (the rules of the server's `attention.ts`)? */
export function hasAttention(run: AutoUpdateRunView): boolean {
	if (run.seen || run.outcome === null) return false;
	if (
		run.outcome === "failed" ||
		run.outcome === "rolled-back" ||
		run.outcome === "reverted" ||
		run.outcome === "held"
	)
		return true;
	return (
		run.held.length > 0 ||
		(run.rebootWaiting && (run.kind === "host" || run.kind === "vm"))
	);
}

/** The versions the host bundle saved, from the `Bundle` step: "Saved versions: a 1.0, b 2.0". */
function savedVersions(steps: RunStep[]): string[] {
	const detail = steps.find((s) => s.name === "Bundle")?.detail ?? "";
	const m = /^Saved versions: (.*)$/s.exec(detail);
	return m?.[1] ? m[1].split(", ").filter(Boolean) : [];
}

function Steps({ steps }: { steps: RunStep[] }) {
	const [log, setLog] = useState<string | null>(null);
	return (
		<>
			<ol className="au-steps">
				{steps.map((s, i) => (
					<li
						// biome-ignore lint/suspicious/noArrayIndexKey: a step name may repeat; the order is the identity
						key={i}
						data-testid="au-step"
					>
						<b>{s.name}</b>
						<Badge kind={STEP_BADGE[s.state]} dot={s.state === "running"}>
							{STEP_LABEL[s.state]}
						</Badge>
						<span className="dim">{durationText(s)}</span>
						<span className="au-step-d">{s.detail}</span>
						{s.jobId ? (
							<Button
								size="sm"
								variant="ghost"
								aria-pressed={log === s.jobId}
								onClick={() =>
									setLog(log === s.jobId ? null : (s.jobId as string))
								}
							>
								Log
							</Button>
						) : null}
					</li>
				))}
			</ol>
			{log ? (
				<RunLog
					source={{
						kind: "job",
						id: log,
						title: steps.find((s) => s.jobId === log)?.name ?? "Log",
					}}
				/>
			) : null}
		</>
	);
}

/** One opened run: its steps, held parts, the safety copy, and (for the host) the saved versions. */
function RunBody({ runId }: { runId: string }) {
	const run = useAutoUpdateRun(runId);
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const asked = useRef<string | null>(null);
	const [confirm, setConfirm] = useState(false);
	const [showLog, setShowLog] = useState(false);

	async function done() {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: ["autoUpdate", "runs"] }),
			queryClient.invalidateQueries({ queryKey: autoUpdateKey }),
		]);
	}

	// Opening a run that Home has an item for is reading it: the item goes. A login that is too old keeps it until the owner
	// confirms with a password (a button), so opening a run never opens a dialog by itself.
	const data = run.data;
	// biome-ignore lint/correctness/useExhaustiveDependencies: once per run
	useEffect(() => {
		if (!data || !hasAttention(data) || asked.current === data.id) return;
		asked.current = data.id;
		trpcClient.autoUpdate.markSeen
			.mutate({ runId: data.id })
			.then(done)
			.catch((cause) => {
				if (isConfirmRequired(cause)) setConfirm(true);
				else
					toast("Could not mark the run as seen", {
						kind: "error",
						sub: errorText(cause),
					});
			});
	}, [data]);

	if (run.isError)
		return (
			<Banner kind="error" title="Could not load the run">
				{errorText(run.error)}
			</Banner>
		);
	if (!data) return <Skeleton lines={3} />;
	const versions = data.kind === "host" ? savedVersions(data.steps) : [];
	return (
		<div className="au-run-body stack-12" data-testid="au-run-body">
			{confirm ? (
				<Banner
					kind="info"
					title="Confirm it's you to clear this from Home"
					action={
						<Button
							size="sm"
							onClick={() =>
								void retryAfterConfirm(() =>
									trpcClient.autoUpdate.markSeen.mutate({ runId: data.id }),
								)
									.then(() => {
										setConfirm(false);
										return done();
									})
									.catch((cause) =>
										toast("Could not mark the run as seen", {
											kind: "error",
											sub: errorText(cause),
										}),
									)
							}
						>
							Mark as seen
						</Button>
					}
				>
					The run is on Home until then.
				</Banner>
			) : null}
			{data.steps.length > 0 ? (
				<Steps steps={data.steps} />
			) : (
				<p className="help">This run recorded no steps.</p>
			)}
			{data.held.length > 0 ? (
				<div data-testid="au-held">
					<h4 className="au-h">Waiting for you</h4>
					<ul className="au-held">
						{data.held.map((p, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: parts have no id; the order is the identity
							<li key={i}>
								<b>{p.what}</b>
								<Badge kind="warn">{HELD_LABEL[p.reason]}</Badge>
								<span className="dim">{p.detail}</span>
							</li>
						))}
					</ul>
				</div>
			) : null}
			{data.rebootWaiting ? (
				<p className="help">
					A reboot is still needed to finish the update. Reboot the host from
					its Maintenance row when it suits you.
				</p>
			) : null}
			{data.safety ? (
				<p className="au-safety">
					<span className="dim">Safety copy: </span>
					<span>{safetyText(data.safety)}</span>
				</p>
			) : null}
			{versions.length > 0 ? (
				<div>
					<h4 className="au-h">Saved versions of the changed packages</h4>
					<ul className="au-versions mono" data-testid="au-versions">
						{versions.map((v) => (
							<li key={v}>{v}</li>
						))}
					</ul>
				</div>
			) : null}
			{data.kind === "host" && data.outcome === "failed" ? (
				<p className="help">A downgrade is manual.</p>
			) : null}
			{data.kind === "host" && holdsKernel(data.held) ? (
				<p className="help">{KERNEL_NOTE}</p>
			) : null}
			{data.jobId ? (
				<div>
					<Button
						size="sm"
						variant="ghost"
						aria-pressed={showLog}
						onClick={() => setShowLog(!showLog)}
					>
						{showLog ? "Hide run log" : "Run log"}
					</Button>
					{showLog ? (
						<RunLog
							source={{ kind: "job", id: data.jobId, title: "Run log" }}
						/>
					) : null}
				</div>
			) : null}
		</div>
	);
}

/** The newest runs of all items, or of one item. A run opens to its steps, held parts and safety copy. */
export function RunHistory({
	itemId,
	limit = 10,
}: {
	itemId?: string;
	limit?: number;
}) {
	const runs = useAutoUpdateRuns(itemId, limit);
	const timeZone = useHostInfo().data?.timeZone;
	const [open, setOpen] = useState<string | null>(null);
	if (runs.isError)
		return (
			<Banner kind="error" title="Could not load the runs">
				{errorText(runs.error)}
			</Banner>
		);
	if (!runs.data) return <Skeleton lines={2} />;
	if (runs.data.length === 0) return <p className="help">No runs yet.</p>;
	return (
		<ul className="au-runs" data-testid="au-runs">
			{runs.data.map((r) => {
				const badge = runBadge(r.outcome, r.level);
				const opened = open === r.id;
				return (
					<li key={r.id} className={opened ? "is-open" : undefined}>
						<button
							type="button"
							className="au-run-h"
							aria-expanded={opened}
							onClick={() => setOpen(opened ? null : r.id)}
						>
							<span className="au-run-t">
								<span title={formatDateTime(r.startedAt, timeZone)}>
									{timeAgo(r.startedAt)}
								</span>
								{itemId ? null : <b>{r.itemName}</b>}
							</span>
							<Badge kind={badge.kind} dot={r.outcome === null}>
								{badge.label}
							</Badge>
							<span className="dim au-run-s">{r.summary}</span>
							<Icon name="chevron-down" size="sm" />
						</button>
						{opened ? <RunBody runId={r.id} /> : null}
					</li>
				);
			})}
		</ul>
	);
}
