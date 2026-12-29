import type { DataDiskUser, DataDiskView, Drive } from "@neo/shared";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { filesHref } from "@/features/files/href";
import { errorText } from "@/features/settings/format";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import { useDriveBlocked } from "../drives/actions";
import type { CardHealth } from "../drives/DriveCard";
import { busLabel, deviceName, driveTitle } from "../drives/format";
import { whenText } from "../drives/health-format";
import {
	DriveTiles,
	HealthChip,
	HealthNotice,
	WhyLine,
} from "../drives/health-parts";
import { formatSize, usageKind } from "../format";
import { Command } from "./Command";
import {
	ActionFailed,
	RenameDialog,
	StopDialog,
	TakeOffDialog,
} from "./dialogs";
import { HeaderCopies, RecoveryKey } from "./Encryption";
import { AFTER_DISK_WORK, useRefreshDataDisks } from "./queries";
import { showDockerImages, UserChips } from "./Users";
import { diskWords, waitingText } from "./words";

/** The step of the set up that runs, for a card whose window was closed. */
function SetUpProgress({ jobId }: { jobId: string | null }) {
	const { job } = useWatchJob(jobId, { invalidate: AFTER_DISK_WORK });
	const at = job?.steps.findIndex((s) => s.state === "running") ?? -1;
	return (
		<Progress
			value={0}
			indeterminate
			label={job?.steps[at]?.label ?? "Setting up the disk"}
			right={job && at >= 0 ? `step ${at + 1} of ${job.steps.length}` : ""}
		/>
	);
}

/** Where the things of machines, apps and Docker can go: the pages that have the disk as a place. */
function Places() {
	return (
		<p className="ddk-line">
			<Icon name="arrow-right" size="sm" />
			<span>
				Put more on it:{" "}
				<NavLink className="btn-link" href="/machines">
					a machine's disk
				</NavLink>
				,{" "}
				<NavLink className="btn-link" href="/docker">
					an app's data
				</NavLink>
				,{" "}
				<button type="button" className="btn-link" onClick={showDockerImages}>
					Docker's images
				</button>{" "}
				or{" "}
				<NavLink className="btn-link" href="/drop/settings">
					Drop
				</NavLink>
			</span>
		</p>
	);
}

/**
 * One data disk: its name and state, the room on it, what uses it, whether it is encrypted, the drive's health, and what the
 * owner can do. It takes the place of the drive's own card.
 */
export function DataDiskCard({
	disk,
	drive,
	users,
	health,
	onSetUp,
}: {
	disk: DataDiskView;
	/** The drive it is on now, when that is connected. */
	drive: Drive | undefined;
	/** What keeps things on it; undefined while that is not known. */
	users: readonly DataDiskUser[] | undefined;
	health: CardHealth | undefined;
	/** Set up again, for one that was cut off. */
	onSetUp: () => void;
}) {
	const blocked = useDriveBlocked();
	const refresh = useRefreshDataDisks();
	const timeZone = useHostInfo().data?.timeZone;
	const [dialog, setDialog] = useState<
		"rename" | "stop" | "eject" | "clear" | null
	>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const words = diskWords(
		disk,
		disk.lastMountedAt === null ? null : whenText(disk.lastMountedAt, timeZone),
	);
	const { state } = disk;
	const connected = state === "ready" || state === "read-only";
	const known = users ?? [];
	const waiting =
		words.bad && state !== "unreadable" ? waitingText(known) : null;
	const again = {
		disabled: busy,
		disabledReason: blocked ?? undefined,
	};
	const total = disk.totalBytes ?? 0;
	const free = disk.freeBytes ?? 0;
	const used = Math.max(0, total - free);
	const percent = total > 0 ? Math.round((used / total) * 100) : 0;

	/** Connects it again: after it was stopped, or when it did not connect by itself. */
	const connect = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.disk.data.retry.mutate({ slot: disk.slot });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			await refresh();
			setBusy(false);
		}
	};

	const block = (title: string, children: ReactNode) => (
		<div className="ddk-block">
			<h3>{title}</h3>
			{children}
		</div>
	);

	return (
		<Card
			title={disk.name}
			subtitle={[
				"Data disk",
				drive ? deviceName(drive.path) : null,
				drive ? busLabel(drive.bus) : null,
				drive ? formatSize(drive.sizeBytes) : null,
				drive ? driveTitle(drive) : null,
			]
				.filter(Boolean)
				.join(" · ")}
			{...(words.bad || health?.view.health === "failing"
				? { tone: "bad" as const }
				: {})}
			actions={
				<div className="drv-chips">
					<Badge kind={words.chip.kind} dot>
						{words.chip.text}
					</Badge>
					{health && health.view.health !== "nodata" ? (
						<HealthChip
							health={health.view.health}
							old={health.box.away !== null}
						/>
					) : null}
					{state === "not-finished" || state === "preparing" ? null : (
						<Badge kind="outline">
							{disk.encrypted ? "Encrypted" : "Not encrypted"}
						</Badge>
					)}
					{disk.removable ? <Badge kind="outline">Removable</Badge> : null}
				</div>
			}
		>
			<div className="dsk-drive">
				{health ? <HealthNotice view={health.view} explained={false} /> : null}
				{state === "preparing" ? <SetUpProgress jobId={disk.jobId} /> : null}
				{connected && total > 0 ? (
					<Progress
						value={percent}
						kind={usageKind(percent)}
						ariaLabel={`${disk.name} is ${percent} percent full`}
						label={`${formatSize(used)} used`}
						right={`${formatSize(free)} free of ${formatSize(total)}`}
					/>
				) : null}
				{words.lead ? <p className="ddk-lead">{words.lead}</p> : null}
				{waiting
					? block(
							"Waiting for it",
							<p>
								{waiting} Nothing is written anywhere else: the system disk is
								not filled in its place.
							</p>,
						)
					: null}
				{words.todo ? block("What to do", <p>{words.todo}</p>) : null}
				{state === "not-set-up" ? (
					<Command line="sudo neo disks repair" label="the command" />
				) : null}
				{words.last ? (
					<div className="ddk-block">
						<p>{words.last.text}</p>
						<Command
							line={words.last.command}
							label="the command that takes it off"
						/>
					</div>
				) : null}
				{known.length > 0
					? block("Used by", <UserChips users={known} />)
					: users && state === "ready"
						? block(
								"Used by",
								<p className="dim">
									Nothing of neod yet. Your own files on it do not count here.
								</p>,
							)
						: null}
				{state === "preparing" ? null : (
					<>
						<RecoveryKey disk={disk} blocked={blocked} />
						{/* a copy is made from the disk itself: nothing to do while it is away */}
						{disk.driveId ? <HeaderCopies disk={disk} /> : null}
					</>
				)}
				{state === "ready" ? (
					<>
						<p className="ddk-line">
							<Icon name="hard-drive" size="sm" />
							<span>
								Its files are at <code>{disk.path}</code>.{" "}
								{disk.removable
									? "It connects by itself when you plug it in."
									: "It connects by itself after every restart."}
							</span>
						</p>
						<Places />
					</>
				) : null}
				{health ? (
					<>
						<DriveTiles view={health.view} box={health.box} chart />
						<WhyLine
							view={health.view}
							box={health.box}
							onRating={health.onRating}
						/>
					</>
				) : null}
				{error ? <ActionFailed text={error} /> : null}
				<div className="dsk-actions row g8 wrap-f">
					{connected ? (
						<NavLink
							className="btn btn-secondary"
							href={filesHref(disk.path, undefined)}
						>
							Open in Files
						</NavLink>
					) : null}
					{state === "stopped" && !(disk.comesBack && !disk.driveId) ? (
						<Button
							variant="primary"
							{...again}
							loading={busy}
							onClick={() => void connect()}
						>
							Use again
						</Button>
					) : null}
					{words.bad &&
					state !== "not-set-up" &&
					state !== "unreadable" &&
					state !== "errors" ? (
						<Button
							variant="primary"
							icon="refresh"
							{...again}
							loading={busy}
							onClick={() => void connect()}
						>
							Look again
						</Button>
					) : null}
					{state === "not-finished" ? (
						<>
							<Button
								variant="primary"
								disabledReason={
									blocked ??
									(drive ? undefined : "The drive is not connected now.")
								}
								onClick={onSetUp}
							>
								Set up again…
							</Button>
							<Button {...again} onClick={() => setDialog("clear")}>
								Take it off
							</Button>
						</>
					) : null}
					{health ? (
						<Button
							icon="activity"
							aria-haspopup="dialog"
							onClick={health.onDetails}
						>
							Health details
						</Button>
					) : null}
					{state === "not-finished" ||
					state === "preparing" ||
					state === "unreadable" ? null : (
						<Button {...again} onClick={() => setDialog("rename")}>
							Rename
						</Button>
					)}
					{connected && disk.removable && drive ? (
						<Button {...again} onClick={() => setDialog("eject")}>
							Eject
						</Button>
					) : null}
					{connected ||
					state === "errors" ||
					(state === "failed" && !disk.connecting) ? (
						<Button {...again} onClick={() => setDialog("stop")}>
							Stop using…
						</Button>
					) : null}
				</div>
			</div>
			{dialog === "rename" ? (
				<RenameDialog
					disk={disk}
					onClose={() => setDialog(null)}
					onDone={refresh}
				/>
			) : null}
			{dialog === "stop" || (dialog === "eject" && drive) ? (
				<StopDialog
					disk={disk}
					users={known}
					{...(dialog === "eject" && drive ? { eject: drive } : {})}
					onClose={() => setDialog(null)}
					onDone={refresh}
				/>
			) : null}
			{dialog === "clear" ? (
				<TakeOffDialog
					slot={disk.slot}
					name={disk.name}
					onClose={() => setDialog(null)}
					onDone={refresh}
				/>
			) : null}
		</Card>
	);
}
