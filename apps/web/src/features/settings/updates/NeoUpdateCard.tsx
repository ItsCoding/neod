import type { NeoUpdateRun, NeoUpdateState } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Kv } from "@/components/ui/kv";
import { Progress } from "@/components/ui/progress";
import { RetryButton } from "@/components/ui/retry-button";
import { ResponsiveTable } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { formatBytes, formatDateTime } from "@/features/machines/format";
import { trpcClient } from "@/lib/trpc";
import { useRefreshWhenDone } from "@/lib/use-watch-job";
import { errorText } from "../format";
import { FeedControls } from "./FeedControls";
import {
	neoUpdateHistoryKey,
	neoUpdateKey,
	useNeoRunLog,
	useNeoUpdateHistory,
	useNeoUpdateState,
} from "./neoUpdateQueries";
import { OfferCard } from "./OfferCard";
import { PendingCard } from "./PendingCard";
import { ReleaseFileCard } from "./ReleaseFileCard";
import { RollbackCard } from "./RollbackCard";
import {
	activeStep,
	CHANNEL_NAME,
	checkedLine,
	runningChannelName,
	STEP_LABEL,
	STEP_ORDER,
	signedByLine,
	stepStatuses,
	undoneDataText,
	whatRun,
} from "./releaseText";

/** The one line that says where the other updates went. */
function MaintenanceLink() {
	return (
		<p className="help">
			Updates for the host, machines and stacks are in{" "}
			<NavLink href="/maintenance/auto-update">
				Maintenance › Auto-update
			</NavLink>
			.
		</p>
	);
}

/**
 * The "neod" cards of Settings > Updates: the running release with the channel and the look at GitHub's signed builds, the build on
 * offer (Update now), the steps of a run while neod restarts, the result and its log, the way back, a build file to install by
 * hand and the history. Every build is signed and checked as root; there is no way to install one that is not. The Updates page
 * lists this component in `cards.ts`.
 */
export function NeoUpdateCard() {
	const state = useNeoUpdateState();
	const data = state.data;
	const history = useNeoUpdateHistory(data?.available === true);
	// a run that ends is in the history and the release shown changed: not after the next slow look
	useRefreshWhenDone(data?.active != null, [neoUpdateHistoryKey, neoUpdateKey]);
	if (!data) {
		return (
			<section aria-label="neod updates" className="stack-16">
				<MaintenanceLink />
				<Card title="neod" subtitle="The release of neod this host runs.">
					{state.isError ? (
						<Banner
							kind="error"
							title="Could not read the update state"
							action={
								<RetryButton
									loading={state.isFetching}
									onClick={() => void state.refetch()}
								/>
							}
						>
							{errorText(state.error)}
						</Banner>
					) : (
						<Skeleton kind="rows" lines={3} />
					)}
				</Card>
			</section>
		);
	}
	return (
		<section aria-label="neod updates" className="stack-16">
			<MaintenanceLink />
			<RunningCard data={data} reconnecting={state.isError} />
			{data.available ? (
				data.active ? (
					<ActiveRun
						run={data.active}
						state={data}
						reconnecting={state.isError}
					/>
				) : (
					<>
						{data.pending?.source !== "upload" ? (
							<OfferCard
								check={data.feed.check}
								running={data.runningVersion}
							/>
						) : null}
						{data.pending ? <PendingCard summary={data.pending} /> : null}
						{data.rollback ? (
							<RollbackCard data={data} rollback={data.rollback} />
						) : null}
						<ReleaseFileCard data={data} />
					</>
				)
			) : (
				<Banner kind="info" title="neod cannot update itself on this host">
					Updating needs the root helper and the installer of a real host. A
					development host shows the state only.
				</Banner>
			)}
			{history.data && history.data.length > 0 ? (
				<HistoryCard rows={history.data} />
			) : null}
		</section>
	);
}

// ---- what runs now, the look at the feed, and the last result ----

function headBadge(data: NeoUpdateState): { kind: BadgeKind; text: string } {
	const check = data.feed.check;
	if (data.active) return { kind: "running", text: "Updating" };
	if (!check) return { kind: "neutral", text: "Not checked" };
	if (!check.ok) return { kind: "warn", text: "Check failed" };
	if (check.candidate) return { kind: "warn", text: "Update available" };
	if (check.blocked === "signature-invalid" || check.blocked === "no-key")
		return { kind: "error", text: "Refused" };
	if (check.blocked) return { kind: "warn", text: "Cannot be installed" };
	if (check.behind) return { kind: "info", text: "Stays on this version" };
	return { kind: "success", text: "Up to date" };
}

function RunningCard({
	data,
	reconnecting,
}: {
	data: NeoUpdateState;
	reconnecting: boolean;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [checking, setChecking] = useState(false);
	const last = data.last;
	const badge = headBadge(data);

	const checkNow = async () => {
		setChecking(true);
		try {
			await trpcClient.neoUpdate.check.mutate();
			await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
		} catch (error) {
			toast("Could not look for new builds", {
				kind: "error",
				sub: errorText(error),
			});
		} finally {
			setChecking(false);
		}
	};

	return (
		<Card
			title="neod"
			subtitle={
				data.available ? undefined : "The release of neod this host runs."
			}
			actions={
				data.available ? (
					<>
						<Badge kind={badge.kind} dot>
							{badge.text}
						</Badge>
						<Button
							size="sm"
							icon="refresh"
							loading={checking}
							disabled={data.active !== null}
							onClick={() => void checkNow()}
						>
							Check now
						</Button>
					</>
				) : undefined
			}
		>
			<Kv
				items={[
					{
						k: "Running",
						value: (
							<span className="row g6 wrap-f">
								<span className="mono">{data.runningVersion}</span>
								<Badge kind="outline">
									{runningChannelName(data.runningVersion)}
								</Badge>
							</span>
						),
					},
					{ k: "Database migrations", value: String(data.runningMigrations) },
					{
						k: "Kept on this host",
						value:
							data.releases.length === 0
								? "Not known on this host"
								: data.releases.map((r) => (
										<span key={r.version} className="row g6 wrap-f">
											<span className="mono">{r.version}</span>
											{r.active ? <Badge kind="running">Running</Badge> : null}
										</span>
									)),
					},
				]}
			/>
			{data.available ? (
				<p className="muted t13 mt12">
					{checkedLine(data.feed.check, Date.now())}
				</p>
			) : null}
			{data.available && !data.active ? (
				<div className="mt16">
					<FeedControls feed={data.feed} />
				</div>
			) : null}
			{last && !data.active ? <LastResult run={last} /> : null}
			{data.careful && !data.active ? (
				<div className="mt12">
					<Banner
						kind="warn"
						title="Do not deploy apps until neod is up to date again"
					>
						{data.careful}
					</Banner>
				</div>
			) : null}
			{reconnecting && data.active ? (
				<p className="muted t12 mt8">
					neod is not answering right now; this page keeps asking.
				</p>
			) : null}
		</Card>
	);
}

function LastResult({ run }: { run: NeoUpdateRun }) {
	const [showLog, setShowLog] = useState(false);
	const log = useNeoRunLog(
		showLog || run.state === "failed" ? run.id : undefined,
		false,
	);
	const what = whatRun(run);
	return (
		<div className="mt16 stack-8">
			{run.state === "succeeded" ? (
				<Banner kind="success" title={`${what} finished`}>
					{formatDateTime(run.finishedAt ?? run.startedAt)}
				</Banner>
			) : run.state === "rolled-back" ? (
				<Banner kind="warn" title={`${what} was undone`}>
					{`neod is back on ${run.fromVersion}. ${(run.reason ?? run.message ?? "The new release did not stay up").replace(/[.\s]*$/, ".")} ${undoneDataText(run)}`}
				</Banner>
			) : (
				<Banner kind="error" title={`${what} did not finish`}>
					{run.reason ?? run.message ?? "The installer reported a failure."}
				</Banner>
			)}
			{run.state === "failed" && run.kind === "update" && run.dbCopy ? (
				<p className="help">
					If neod does not work after this, go back by hand on the host:
					<code className="mono upd-cmd">
						sudo neo update rollback {run.fromVersion}
						{run.toMigrations > run.fromMigrations ? " --with-db" : ""}
					</code>
				</p>
			) : null}
			{run.channel && run.signedBy ? (
				<p className="muted t12">
					{CHANNEL_NAME[run.channel]} build.{" "}
					{signedByLine(run.channel, run.signedBy)}.
				</p>
			) : null}
			{run.state === "succeeded" && !showLog ? (
				<Button size="sm" variant="ghost" onClick={() => setShowLog(true)}>
					Show the installer log
				</Button>
			) : null}
			{log.data && log.data.lines.length > 0 ? (
				<LogBox lines={log.data.lines} />
			) : null}
		</div>
	);
}

function LogBox({ lines }: { lines: string[] }) {
	return (
		<pre
			className="mono t12"
			role="log"
			aria-label="Installer log"
			// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable log must be reachable by keyboard
			tabIndex={0}
			style={{
				maxHeight: 260,
				overflow: "auto",
				margin: 0,
				padding: 10,
				background: "var(--surface-2)",
				border: "1px solid var(--line)",
				borderRadius: 6,
				whiteSpace: "pre-wrap",
				wordBreak: "break-all",
			}}
		>
			{lines.join("\n")}
		</pre>
	);
}

// ---- a run in progress ----

function ActiveRun({
	run,
	state,
	reconnecting,
}: {
	run: NeoUpdateRun;
	state: NeoUpdateState;
	reconnecting: boolean;
}) {
	const log = useNeoRunLog(run.state === "running" ? run.id : undefined, true);
	// the page saw neod not answering during this run: what comes after is the health check, not the install
	const [restarted, setRestarted] = useState(false);
	useEffect(() => {
		if (reconnecting) setRestarted(true);
	}, [reconnecting]);
	const verb = run.kind === "update" ? "Installing" : "Rolling back to";
	const active = activeStep({ run, state, restarted, reconnecting });
	const status = stepStatuses(active);
	const upload = state.upload;
	return (
		<Card
			title={`${verb} ${run.toVersion}`}
			subtitle="neod restarts during this; machines, containers and terminal sessions keep running."
		>
			{run.kind === "update" ? (
				<ol className="upd-steps" aria-label="Steps of the update">
					{STEP_ORDER.map((id) => (
						<li
							key={id}
							data-status={status[id]}
							aria-current={status[id] === "active" ? "step" : undefined}
						>
							<span className="upd-step-mark">
								{status[id] === "done" ? (
									<Icon name="check" size="sm" />
								) : status[id] === "active" ? (
									<Icon name="loader" size="sm" className="spin" />
								) : (
									<span className="upd-step-dot" />
								)}
							</span>
							<span>
								{STEP_LABEL[id]}
								<span className="sr-only">
									{status[id] === "done"
										? " (done)"
										: status[id] === "active"
											? " (now)"
											: ""}
								</span>
							</span>
							{id === "download" && status[id] === "active" && upload ? (
								<span className="mono t12">
									{formatBytes(upload.receivedBytes)} of{" "}
									{formatBytes(upload.sizeBytes)}
								</span>
							) : null}
							{id === "download" && status[id] === "active" && upload ? (
								<div className="upd-step-more">
									<Progress
										thin
										ariaLabel="Download"
										value={upload.receivedBytes}
										max={Math.max(1, upload.sizeBytes)}
									/>
								</div>
							) : null}
						</li>
					))}
				</ol>
			) : (
				<Progress indeterminate ariaLabel={`${verb} ${run.toVersion}`} />
			)}
			{reconnecting ? (
				<p className="muted t13 mt12">
					neod is restarting. This page reconnects by itself.
				</p>
			) : null}
			{log.data && log.data.lines.length > 0 ? (
				<div className="mt12">
					<LogBox lines={log.data.lines} />
				</div>
			) : null}
		</Card>
	);
}

// ---- history ----

function RunBadge({ run }: { run: NeoUpdateRun }) {
	if (run.state === "succeeded")
		return (
			<Badge kind="success" dot>
				Done
			</Badge>
		);
	if (run.state === "rolled-back")
		return (
			<Badge kind="warn" dot>
				Undone
			</Badge>
		);
	if (run.state === "failed")
		return (
			<Badge kind="error" dot>
				Failed
			</Badge>
		);
	return <Badge kind="running">Running</Badge>;
}

/** "Release build, signed with neod's release key (…)" and, for a run that did not stay, why. */
function RunBuild({ run }: { run: NeoUpdateRun }) {
	return (
		<span className="t12 muted">
			{run.channel && run.signedBy
				? `${CHANNEL_NAME[run.channel]} · ${signedByLine(run.channel, run.signedBy)}`
				: run.kind === "rollback"
					? "Back to a release kept on this host"
					: ""}
			{run.state === "rolled-back" || run.state === "failed"
				? ` ${run.reason ?? run.message ?? ""}`
				: ""}
		</span>
	);
}

function HistoryCard({ rows }: { rows: NeoUpdateRun[] }) {
	return (
		<Card title="History" subtitle="Updates and rollbacks, newest first." flush>
			<ResponsiveTable
				rows={rows}
				rowKey={(r) => r.id}
				empty={
					<Empty
						icon="package"
						title="Nothing yet"
						text="Updates and rollbacks show up here."
					/>
				}
				columns={[
					{
						key: "when",
						label: "When",
						render: (r) => formatDateTime(r.startedAt),
					},
					{
						key: "what",
						label: "What",
						render: (r) => (
							<div className="stack-8">
								<span>
									{r.kind === "update" ? "Update" : "Rollback"}{" "}
									<span className="mono">
										{r.fromVersion} → {r.toVersion}
									</span>
								</span>
								<RunBuild run={r} />
							</div>
						),
					},
					{
						key: "state",
						label: "Result",
						render: (r) => <RunBadge run={r} />,
					},
				]}
				title={(r) =>
					`${r.kind === "update" ? "Update" : "Rollback"} to ${r.toVersion}`
				}
				sub={(r) => (
					<>
						{formatDateTime(r.startedAt)}
						<br />
						<RunBuild run={r} />
					</>
				)}
				trail={(r) => <RunBadge run={r} />}
			/>
		</Card>
	);
}
