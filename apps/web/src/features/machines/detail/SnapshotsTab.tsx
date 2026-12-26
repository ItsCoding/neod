import type { MachineDetail, Snapshot } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { snapshotsKey } from "@/features/machines/detail/queries";
import {
	DeleteSnapshotDialog,
	RollbackDialog,
	TakeSnapshotDialog,
} from "@/features/machines/detail/SnapshotDialogs";
import {
	formatBytes,
	formatDateTime,
	stateLabel,
} from "@/features/machines/format";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";

/** "5 min ago", "3 h ago", "2 days ago". */
export function ago(at: number, now: number): string {
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	if (minutes < 60 * 48) return `${Math.round(minutes / 60)} h ago`;
	return `${Math.round(minutes / 1440)} days ago`;
}

type Open =
	| { kind: "take" }
	| { kind: "rollback"; snapshot: Snapshot }
	| { kind: "delete"; snapshot: Snapshot };

/** "RAM 2.1 GB" for an internal snapshot, the files it takes for an external one, a dash when it is not known. */
export function snapshotSize(s: Snapshot): string {
	if (s.kind === "internal" && s.memoryBytes)
		return `RAM ${formatBytes(s.memoryBytes)}`;
	if (s.kind === "external" && s.sizeBytes) return formatBytes(s.sizeBytes);
	return "–";
}

/** The snapshot history of a machine as a time line: "now" on top, the newest snapshot below it. */
export function SnapshotsTab({ m }: { m: MachineDetail }) {
	const timeZone = useHostInfo().data?.timeZone;
	const queryClient = useQueryClient();
	const [open, setOpen] = useState<Open | null>(null);
	const list = useQuery({
		queryKey: snapshotsKey(m.name),
		queryFn: (): Promise<Snapshot[]> =>
			trpcClient.machines.snapshots.list.query({ name: m.name }),
	});

	// A snapshot made, rolled back or deleted by someone else shows up as the machine's operation ending.
	const busy = m.busy;
	useEffect(() => {
		if (busy === null)
			void queryClient.invalidateQueries({ queryKey: snapshotsKey(m.name) });
	}, [busy, m.name, queryClient]);

	if (list.isLoadingError)
		return (
			<Banner kind="error" title="Could not load the snapshots">
				{list.error instanceof Error ? list.error.message : "Try again."}
			</Banner>
		);
	if (!list.data)
		return (
			<Card>
				<Skeleton kind="rows" lines={2} />
			</Card>
		);

	const snapshots = [...list.data].sort((a, b) => b.createdAt - a.createdAt);
	const base = snapshots.find((s) => s.current);
	const now = Date.now();
	const locked = m.busy !== null;
	const take = (
		<Button
			variant="primary"
			size="sm"
			icon="camera"
			disabled={locked}
			onClick={() => setOpen({ kind: "take" })}
		>
			Take snapshot
		</Button>
	);

	return (
		<>
			<SectionHead
				title="Snapshots"
				count={snapshots.length}
				actions={snapshots.length > 0 ? take : undefined}
			/>
			{m.state === "stopped" ? (
				<p className="help mb12">
					<Icon name="info" size="sm" /> {m.name} is stopped, so snapshots
					capture the disk only. That is perfectly consistent.
				</p>
			) : null}
			{snapshots.length === 0 ? (
				<Card>
					<Empty
						icon="camera"
						title="No snapshots yet"
						text="A snapshot is a restore point. Take one before upgrades or risky changes, and roll back in seconds if something breaks."
						actions={take}
					/>
				</Card>
			) : (
				<ol className="mch-snl">
					<li className="mch-sn is-now">
						<span className="mch-snd" />
						<div className="mch-snc">
							<div className="row g8 wrap-f">
								<b>Now</b>
								<Badge kind="info" icon="circle-dot">
									You are here
								</Badge>
								<Badge
									kind={m.state === "running" ? "running" : "neutral"}
									dot={m.state === "running"}
								>
									{stateLabel(m.state)}
								</Badge>
							</div>
							<p className="dim t12">
								{base ? (
									<>
										Live state, based on{" "}
										<span className="mono">{base.name}</span>. Changes since{" "}
										{formatDateTime(base.createdAt, timeZone)} are not captured
										in any snapshot.
									</>
								) : (
									"Live state. No snapshot is its base yet."
								)}
							</p>
						</div>
					</li>
					{snapshots.map((s) => (
						<li
							key={s.name}
							className={s.current ? "mch-sn is-base" : "mch-sn"}
						>
							<span className="mch-snd" />
							<div className="mch-snc">
								<div className="mch-snh">
									<div className="min0">
										<div className="row g8 wrap-f">
											<b className="mono">{s.name}</b>
											{s.current ? (
												<Badge kind="outline" sq>
													Current base
												</Badge>
											) : null}
											<Badge kind={s.includesMemory ? "info" : "neutral"} sq>
												{s.includesMemory ? "Includes memory" : "Disk only"}
											</Badge>
										</div>
										{s.description ? (
											<p className="mch-sndesc">{s.description}</p>
										) : null}
									</div>
									<div className="mch-snact">
										<Button
											size="sm"
											icon="undo"
											disabled={locked}
											onClick={() => setOpen({ kind: "rollback", snapshot: s })}
										>
											Roll back
										</Button>
										<Button
											size="sm"
											variant="ghost"
											iconOnly
											icon="trash"
											aria-label={`Delete snapshot ${s.name}`}
											disabled={locked}
											onClick={() => setOpen({ kind: "delete", snapshot: s })}
										/>
									</div>
								</div>
								<div className="mch-snm">
									<span>
										<Icon name="clock" size="xs" />
										{formatDateTime(s.createdAt, timeZone)} ·{" "}
										{ago(s.createdAt, now)}
									</span>
									<span title="Size">
										<Icon name="hard-drive" size="xs" />
										{snapshotSize(s)}
									</span>
									<span>
										<Icon name="git-commit" size="xs" />
										parent{" "}
										{s.parent ? (
											<span className="mono">{s.parent}</span>
										) : (
											"none (root)"
										)}
									</span>
								</div>
							</div>
						</li>
					))}
				</ol>
			)}
			{open?.kind === "take" ? (
				<TakeSnapshotDialog
					machine={m}
					existing={snapshots.map((s) => s.name)}
					onClose={() => setOpen(null)}
				/>
			) : null}
			{open?.kind === "rollback" ? (
				<RollbackDialog
					machine={m}
					snapshot={open.snapshot}
					onClose={() => setOpen(null)}
				/>
			) : null}
			{open?.kind === "delete" ? (
				<DeleteSnapshotDialog
					machine={m}
					snapshot={open.snapshot}
					onClose={() => setOpen(null)}
				/>
			) : null}
		</>
	);
}
