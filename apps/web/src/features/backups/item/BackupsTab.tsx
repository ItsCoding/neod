import type {
	BackupItemView,
	BackupRunView,
	RestorePointView,
} from "@neo/shared";
import { useEffect, useRef } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Menu, type MenuItem } from "@/components/ui/menu";
import { ConsistencyBadge } from "@/features/backups/shared";
import { useWideLayout } from "@/features/native/app-host";
import { usePoints, useRuns } from "../queries";
import { useRestoreGoneReason } from "../servers/queries";
import {
	blockerFor,
	needsRepository,
	runBlock,
	useGate,
} from "../shell/BackupsFrame";
import {
	formatBytes,
	formatDateTime,
	formatTime,
	useZone,
} from "../shell/format";
import { RunProgress } from "../shell/job-progress";
import { keptWords } from "../shell/keep";
import {
	dayWord,
	groupByDay,
	keepWords,
	plural,
	resultFilterOf,
} from "../shell/model";
import { LoadError } from "../shell/parts";
import { RunLog } from "../shell/run-log";
import {
	available as browseAvailable,
	canBrowse as canBrowseKind,
} from "./BrowseTab";
import { useVerify } from "./useVerify";

/** The restore point a run made, when it still exists (a machine's point is the run itself; a stack's is its snapshot). */
export function pointOfRun(
	run: BackupRunView,
	points: readonly RestorePointView[],
): RestorePointView | undefined {
	return points.find(
		(p) =>
			p.pointId === run.id ||
			p.runId === run.id ||
			(run.snapshotId !== null &&
				(p.pointId === run.snapshotId || p.snapshotId === run.snapshotId)),
	);
}

function RunBadge({ run }: { run: BackupRunView }) {
	const result = resultFilterOf(run);
	if (result === "running") return <Badge kind="running">Running</Badge>;
	if (result === "failed")
		return (
			<Badge kind="error" dot>
				{run.result === "interrupted" ? "Interrupted" : "Failed"}
			</Badge>
		);
	if (result === "skipped")
		return (
			<Badge kind="warn" dot>
				Skipped
			</Badge>
		);
	if ((run.warnings ?? 0) > 0)
		return (
			<span title="Some files could not be read and were not copied; the note says which">
				<Badge kind="warn" dot>
					Saved with warnings
				</Badge>
			</span>
		);
	if (run.verifiedAt)
		return (
			<span title={`Verified ${formatDateTime(run.verifiedAt)}`}>
				<Badge kind="success" dot>
					Verified
				</Badge>
			</span>
		);
	return <Badge kind="neutral">Saved</Badge>;
}

/** The "Backups" tab: every backup of the item as a vertical timeline by day, with what can be done with each. */
export function BackupsTab({
	item,
	onRestore,
	onRun,
	onTurnOn,
	onDelete,
	onNote,
	onBrowse,
}: {
	item: BackupItemView;
	onRestore: (pointId: string) => void;
	onRun: () => void;
	onTurnOn: () => void;
	onDelete: (pointId: string, label: string, note?: string) => void;
	onNote: (run: BackupRunView, label: string) => void;
	onBrowse: (pointId: string) => void;
}) {
	const zone = useZone();
	const wide = useWideLayout();
	const gate = useGate();
	const blocker = blockerFor(gate, item.kind);
	const goneReason = useRestoreGoneReason(item);
	const go = useGo();
	const verifyPoint = useVerify(item.id);
	const runs = useRuns(
		{ itemId: item.id, kinds: ["backup"], limit: 100 },
		{ running: item.running },
	);
	const points = usePoints(item.id);
	// A backup is called pruned only once the list of restore points has been read: while it loads, or when it cannot be read, the
	// page does not call anything pruned (what the server knew from an earlier look is not shown as a fact; on an error the page says so below).
	const prunedNow = (run: BackupRunView): boolean =>
		run.pruned && points.isSuccess;
	// The server judges each run by the list it read for the points. The runs may have been asked for before that list was read
	// (both start together), and a request that is in flight is not asked again by an invalidation: once the runs are in, ask
	// once more for each list that was read.
	const askedFor = useRef(0);
	const { isFetching, refetch } = runs;
	const pointsAt = points.isSuccess ? points.dataUpdatedAt : 0;
	const haveRuns = runs.data !== undefined;
	useEffect(() => {
		if (pointsAt === 0 || isFetching || !haveRuns) return;
		if (pointsAt <= askedFor.current) return;
		askedFor.current = pointsAt;
		void refetch();
	}, [pointsAt, haveRuns, isFetching, refetch]);
	if (runs.isError)
		return (
			<LoadError
				title="Could not load the backups"
				error={runs.error}
				loading={runs.isFetching}
				onRetry={() => void runs.refetch()}
			/>
		);
	if (!runs.data) return <Skeleton kind="rows" lines={3} />;
	if (runs.data.length === 0) {
		return (
			<Card>
				<Empty
					icon="hard-drive"
					title="No backups yet"
					text={
						needsRepository(gate, item.kind)
							? "Create the backup repository in Storage first."
							: item.enabled
								? "The first scheduled backup is on its way. You can also back up now."
								: "Back up now, or switch the schedule on."
					}
					actions={
						<>
							<Button
								variant="primary"
								icon="play"
								{...(blocker || runBlock(gate, item.kind, item.target)
									? {
											disabledReason:
												blocker ??
												(runBlock(gate, item.kind, item.target) as string),
										}
									: {})}
								onClick={onRun}
							>
								Back up now
							</Button>
							{needsRepository(gate, item.kind) ? (
								<Button
									icon="hard-drive"
									onClick={() => go("/backups/storage")}
								>
									Open Storage
								</Button>
							) : null}
							{item.enabled ? null : (
								<Button icon="power" onClick={onTurnOn}>
									Turn on backups
								</Button>
							)}
						</>
					}
				/>
			</Card>
		);
	}
	const days = groupByDay(runs.data, zone);
	const now = Date.now();
	return (
		<div data-testid="bk-backups">
			<div className="bk-tl">
				{days.map((day) => (
					<section
						key={day.key}
						className="bk-tl-d"
						aria-label={dayWord(day.at, now, zone)}
					>
						<h4>
							<b>{dayWord(day.at, now, zone)}</b>
							<span>{plural(day.runs.length, "backup")}</span>
						</h4>
						{day.runs.map((run) => {
							const result = resultFilterOf(run);
							const point =
								result === "done" && !prunedNow(run)
									? pointOfRun(run, points.data ?? [])
									: undefined;
							const pointId = point?.pointId;
							// what a failed run left in the repository can only be deleted
							const left =
								result === "failed"
									? pointOfRun(run, points.data ?? [])?.pointId
									: undefined;
							const label = formatDateTime(run.startedAt, zone);
							const canBrowse = browseAvailable && canBrowseKind(item.kind);
							// a backup that failed or is gone cannot be kept; the iCloud archive has no single backups
							const canNote =
								result === "done" && !prunedNow(run) && item.kind !== "icloud";
							const noteLabel = run.note ? "Edit note…" : "Add note…";
							const noteItem: MenuItem = {
								label: noteLabel,
								icon: "edit",
								onSelect: () => onNote(run, label),
							};
							const kept = prunedNow(run) ? null : keptWords(run, now, zone);
							const menu: MenuItem[] = pointId
								? [
										{
											label: "Restore…",
											icon: "undo",
											// a removed server takes no restore (the server refuses it too); a database dump can still be
											// restored as a file, so a backup that holds one keeps the action
											disabled:
												gate.blocker !== null ||
												(goneReason !== undefined && !point?.dumps?.length),
											...(goneReason !== undefined && !point?.dumps?.length
												? { right: "Server removed" }
												: {}),
											onSelect: () => onRestore(pointId),
										},
										...(canBrowse
											? [
													{
														label: "Browse",
														icon: "folder" as const,
														onSelect: () => onBrowse(pointId),
													},
												]
											: []),
										{
											label: "Verify",
											icon: "shield-check",
											disabled: gate.blocker !== null,
											onSelect: () => void verifyPoint(pointId),
										},
										...(canNote ? [noteItem] : []),
										{ divider: true },
										{
											label: "Delete…",
											icon: "trash",
											danger: true,
											disabled: gate.blocker !== null,
											onSelect: () => onDelete(pointId, label, run.note),
										},
									]
								: result === "failed"
									? [
											{
												label: "Retry now",
												icon: "refresh",
												disabled:
													blocker !== null ||
													runBlock(gate, item.kind, item.target) !== null,
												onSelect: onRun,
											},
											...(left
												? [
														{ divider: true as const },
														{
															label: "Delete…",
															icon: "trash" as const,
															danger: true,
															disabled: gate.blocker !== null,
															onSelect: () => onDelete(left, label, run.note),
														},
													]
												: []),
										]
									: canNote
										? [noteItem]
										: [];
							const noteButton = canNote ? (
								<Button
									variant="ghost"
									size="sm"
									icon="edit"
									aria-label={`${run.note ? "Edit" : "Add"} the note of the backup of ${label}`}
									onClick={() => onNote(run, label)}
								>
									Note
								</Button>
							) : null;
							return (
								<div
									key={run.id}
									className={`bk-ev is-${result}`}
									data-testid="bk-point"
									data-result={result}
								>
									<span className="bk-pin" />
									<div className="bk-ev-b">
										<div className="bk-ev-h">
											<b className="mono">{formatTime(run.startedAt, zone)}</b>
											<RunBadge run={run} />
											{result === "done" ? (
												<span className="bk-ev-sz">
													{formatBytes(run.bytes)}
													{run.addedBytes ? (
														<i>+{formatBytes(run.addedBytes)} new</i>
													) : null}
												</span>
											) : null}
											{result === "done" && run.consistency ? (
												<ConsistencyBadge value={run.consistency} />
											) : null}
											{run.trigger === "manual" && result === "done" ? (
												<Badge kind="outline">Started by you</Badge>
											) : null}
											{run.trigger === "pre-update" ? (
												<Badge kind="outline">Before an update</Badge>
											) : null}
											{result === "done" && prunedNow(run) ? (
												<Badge kind="outline">Pruned, cannot be restored</Badge>
											) : null}
											{kept ? <Badge kind="info">{kept}</Badge> : null}
										</div>
										{run.note ? (
											<div className="bk-ev-label" data-testid="bk-user-note">
												{run.note}
											</div>
										) : null}
										{result === "failed" || result === "skipped" ? (
											<div className="bk-ev-err mono">
												{run.error ?? "The backup did not finish."}
											</div>
										) : null}
										{result === "done" && run.error ? (
											<div className="bk-ev-note" data-testid="bk-note">
												{run.error}
											</div>
										) : null}
										{result === "running" ? (
											<div className="bk-ev-run">
												<RunProgress jobId={run.jobId} />
											</div>
										) : null}
										{item.kind.startsWith("server-") ||
										item.kind === "icloud" ? (
											<RunLog jobId={run.jobId} label={label} />
										) : null}
									</div>
									<div className="bk-ev-a">
										{menu.length === 0 ? null : wide ? (
											<>
												{pointId ? (
													<>
														<Button
															variant="ghost"
															size="sm"
															icon="undo"
															aria-label={`Restore the backup of ${label}`}
															{...(gate.blocker
																? { disabledReason: gate.blocker }
																: {})}
															onClick={() => onRestore(pointId)}
														>
															Restore
														</Button>
														{canBrowse ? (
															<Button
																variant="ghost"
																size="sm"
																icon="folder"
																aria-label={`Browse the backup of ${label}`}
																onClick={() => onBrowse(pointId)}
															>
																Browse
															</Button>
														) : null}
														<Button
															variant="ghost"
															size="sm"
															icon="shield-check"
															aria-label={`Verify the backup of ${label}`}
															onClick={() => void verifyPoint(pointId)}
														>
															Verify
														</Button>
														<Button
															variant="ghost"
															size="sm"
															icon="trash"
															aria-label={`Delete the backup of ${label}`}
															onClick={() => onDelete(pointId, label, run.note)}
														>
															Delete
														</Button>
														{noteButton}
													</>
												) : canNote ? (
													noteButton
												) : (
													<Button
														variant="ghost"
														size="sm"
														icon="refresh"
														{...(blocker ||
														runBlock(gate, item.kind, item.target)
															? {
																	disabledReason:
																		blocker ??
																		(runBlock(
																			gate,
																			item.kind,
																			item.target,
																		) as string),
																}
															: {})}
														onClick={onRun}
													>
														Retry now
													</Button>
												)}
												{left ? (
													<Button
														variant="ghost"
														size="sm"
														icon="trash"
														aria-label={`Delete the backup of ${label}`}
														{...(gate.blocker
															? { disabledReason: gate.blocker }
															: {})}
														onClick={() => onDelete(left, label, run.note)}
													>
														Delete
													</Button>
												) : null}
											</>
										) : (
											<Menu
												align="end"
												label={`Actions for the backup of ${label}`}
												items={menu}
												trigger={
													<Button
														variant="ghost"
														size="sm"
														iconOnly
														icon="more-horizontal"
														aria-label={`Actions for the backup of ${label}`}
													/>
												}
											/>
										)}
									</div>
								</div>
							);
						})}
					</section>
				))}
			</div>
			<p className="bk-help">
				{item.kind === "icloud"
					? "Nothing is deleted from the archive: a file removed in iCloud stays, and a changed Drive file keeps up to ten earlier versions."
					: `Backups are kept as set on the Schedule tab: ${keepWords(item.schedule.retention).replace("keeps ", "")}. The newest good backup is never deleted.`}
			</p>
			{points.isError ? (
				<p className="bk-help">
					<Icon name="alert-circle" size="sm" /> The restore points could not be
					read; Restore is not available now.
				</p>
			) : null}
		</div>
	);
}
