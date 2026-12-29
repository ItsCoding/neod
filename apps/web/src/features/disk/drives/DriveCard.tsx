import {
	type Drive,
	type DriveFs,
	type DriveHealthView,
	type DrivePartition,
	driveLayoutDigest,
	type SystemMoveInfo,
} from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { filesHref } from "@/features/files/href";
import { trpcClient } from "@/lib/trpc";
import { formatSize } from "../format";
import {
	canHandle,
	canMountType,
	type DriveRunner,
	lock,
	neoMountOf,
	useDriveRunner,
} from "./actions";
import { EraseOldDiskDialog } from "./EraseOldDiskDialog";
import { FormatDialog } from "./FormatDialog";
import {
	barSummary,
	busLabel,
	deviceName,
	driveTitle,
	partitionName,
	usedText,
} from "./format";
import {
	DriveTiles,
	type HealthBox,
	HealthChip,
	HealthNotice,
	WhyLine,
} from "./health-parts";
import { PartitionDialog } from "./PartitionDialog";

/** The bar: one segment per partition in the order of the drive, what no partition covers left empty. */
export function PartitionBar({ drive }: { drive: Drive }) {
	const total = drive.sizeBytes;
	if (total <= 0) return null;
	const covered = drive.partitions.reduce((s, p) => s + p.sizeBytes, 0);
	return (
		<div className="dsk-bar" role="img" aria-label={barSummary(drive)}>
			{drive.partitions.map((p, i) => (
				<i
					key={p.path}
					className={`dsk-c${i % 8}`}
					style={{ flexGrow: p.sizeBytes, flexBasis: 0 }}
					title={`${partitionName(p)} · ${formatSize(p.sizeBytes)}${p.fsType ? ` · ${p.fsType}` : ""}`}
				/>
			))}
			{covered < total ? (
				<i
					className="dsk-bar-free"
					style={{ flexGrow: total - covered, flexBasis: 0 }}
					title={`Not partitioned · ${formatSize(total - covered)}`}
				/>
			) : null}
		</div>
	);
}

/** Mount, Open in Files and Unmount of one partition of a removable drive. */
function PartitionActions({
	drive,
	partition,
	runner,
	onFormat,
}: {
	drive: Drive;
	partition: DrivePartition;
	runner: DriveRunner;
	onFormat: (partition: DrivePartition) => void;
}) {
	return (
		<>
			<MountButtons drive={drive} partition={partition} runner={runner} />
			{drive.changeable ? (
				<Button
					size="sm"
					variant="danger"
					{...lock(runner)}
					aria-label={`Format ${partitionName(partition)}`}
					onClick={() => onFormat(partition)}
				>
					Format…
				</Button>
			) : null}
		</>
	);
}

function MountButtons({
	drive,
	partition,
	runner,
}: {
	drive: Drive;
	partition: DrivePartition;
	runner: DriveRunner;
}) {
	if (!canHandle(drive)) return null;
	const name = partitionName(partition);
	const where = neoMountOf(partition);
	if (where !== undefined)
		return (
			<>
				<NavLink
					className="btn btn-secondary btn-sm"
					href={filesHref(where, undefined)}
				>
					Open in Files
				</NavLink>
				<Button
					size="sm"
					loading={runner.busy === `unmount:${partition.path}`}
					{...lock(runner)}
					aria-label={`Unmount ${name}`}
					onClick={() =>
						void runner.run(
							`unmount:${partition.path}`,
							{
								busy: `Unmounting ${name}…`,
								failed: `Could not unmount ${name}`,
								done: () => `Unmounted ${name}`,
							},
							() =>
								trpcClient.disk.drive.unmount.mutate({
									partition: partition.path,
									driveId: drive.id,
									expect: driveLayoutDigest(drive),
								}),
						)
					}
				>
					Unmount
				</Button>
			</>
		);
	if (partition.mountpoints.length > 0 || !partition.fsType) return null;
	if (!canMountType(partition.fsType))
		return (
			<span className="dim t12" data-testid="not-mountable">
				neod cannot mount {partition.fsType}
			</span>
		);
	return (
		<Button
			size="sm"
			variant="primary"
			loading={runner.busy === `mount:${partition.path}`}
			{...lock(runner)}
			aria-label={`Mount ${name}`}
			onClick={() =>
				void runner.run(
					`mount:${partition.path}`,
					{
						busy: `Mounting ${name}…`,
						failed: `Could not mount ${name}`,
						done: (result) => `Mounted ${name} at ${result.mountPoint}`,
					},
					() =>
						trpcClient.disk.drive.mount.mutate({
							partition: partition.path,
							driveId: drive.id,
							expect: driveLayoutDigest(drive),
						}),
				)
			}
		>
			Mount
		</Button>
	);
}

/** The partitions of a drive: device, mount point, type, size and what is used. The rows wrap in a narrow frame. */
function PartitionTable({
	drive,
	actions,
}: {
	drive: Drive;
	/** The buttons of each row; null: the table only shows (a locked drive). */
	actions: {
		runner: DriveRunner;
		onFormat: (partition: DrivePartition) => void;
	} | null;
}) {
	return (
		<table className={`dsk-table dsk-ptable${actions ? " has-actions" : ""}`}>
			<caption className="sr-only">Partitions of {driveTitle(drive)}</caption>
			<thead>
				<tr>
					<th scope="col">Partition</th>
					<th scope="col">Mount point</th>
					<th scope="col">Type</th>
					<th scope="col" className="r">
						Size
					</th>
					<th scope="col" className="r">
						Used
					</th>
					{actions ? (
						<th scope="col" className="r">
							<span className="sr-only">Actions</span>
						</th>
					) : null}
				</tr>
			</thead>
			<tbody>
				{drive.partitions.map((p, i) => (
					<tr key={p.path}>
						<th scope="row">
							<i className={`dsk-sw dsk-c${i % 8}`} aria-hidden="true" />
							<span className="mono">{partitionName(p)}</span>
							{p.label ? <span className="dim"> {p.label}</span> : null}
						</th>
						<td data-label="Mount point">
							{p.mountpoints.length > 0 ? (
								<span className="mono">{p.mountpoints.join(", ")}</span>
							) : (
								<span className="dim">
									{p.use.includes("swap") ? "Swap" : "-"}
								</span>
							)}
						</td>
						<td data-label="Type">
							{p.fsType ?? <span className="dim">-</span>}
						</td>
						<td className="r" data-label="Size">
							{formatSize(p.sizeBytes)}
						</td>
						<td className="r" data-label="Used">
							{usedText(p) ?? <span className="dim">-</span>}
						</td>
						{actions ? (
							<td className="r dsk-pact">
								<PartitionActions
									drive={drive}
									partition={p}
									runner={actions.runner}
									onFormat={actions.onFormat}
								/>
							</td>
						) : null}
					</tr>
				))}
			</tbody>
		</table>
	);
}

/** The health of a drive on its card, and what opens from it. */
export interface CardHealth {
	view: DriveHealthView;
	box: HealthBox;
	onDetails: () => void;
	onRating: () => void;
}

/**
 * One physical drive: its health, what it is, whether it may be changed, how it is divided and what is on each part. A removable
 * drive that only neo's own mounts hold gets Mount, Open in Files, Unmount and Eject; a drive that may be changed gets Format
 * and Partition. A locked drive shows its reason and no button for a change. Without `health` (not read yet, or it could not be
 * read) the card is the drive alone.
 */
export function DriveCard({
	drive,
	formats,
	systemMove,
	health,
	onSetUp,
}: {
	drive: Drive;
	/** The file systems the host can make (from the list); absent: ext4 only. */
	formats?: readonly DriveFs[] | undefined;
	/** The system move of the host (the record), when there is one: it decides whether this card offers to erase the old system disk. */
	systemMove?: SystemMoveInfo | undefined;
	health?: CardHealth | undefined;
	/** Opens the set up as a data disk. The dialog is the page's: this card goes while the work runs. */
	onSetUp?: (() => void) | undefined;
}) {
	const runner = useDriveRunner();
	const [dialog, setDialog] = useState<
		| { kind: "format"; target?: DrivePartition }
		| { kind: "partition" }
		| { kind: "erase-old" }
		| null
	>(null);
	const unused = !drive.removable && drive.changeable && drive.use.length === 0;
	const noMedium = drive.sizeBytes <= 0;
	const handle = canHandle(drive);
	const anyMounted = drive.partitions.some((p) => p.mountpoints.length > 0);
	// The helper decides (the record, the date, the identity); this only chooses whether to show the button.
	const erasable =
		systemMove?.canErase === true &&
		systemMove.oldDriveId === drive.id &&
		drive.use.includes("old-system");
	const view = health?.view;
	// the health's title says what kind of drive it is; the model stays beside it
	const model = view && drive.model ? driveTitle(drive) : null;
	const subtitle = [
		deviceName(drive.path),
		busLabel(drive.bus),
		noMedium ? "No medium" : formatSize(drive.sizeBytes),
		model,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<Card
			title={view?.title ?? driveTitle(drive)}
			subtitle={subtitle}
			{...(view?.health === "failing" ? { tone: "bad" as const } : {})}
			actions={
				<div className="drv-chips">
					{health ? (
						<HealthChip
							health={health.view.health}
							old={health.box.away !== null}
						/>
					) : null}
					{drive.removable ? <Badge kind="outline">Removable</Badge> : null}
					{drive.use.includes("old-system") ? (
						<Badge kind="warn">Old system disk</Badge>
					) : null}
					{drive.use.includes("move-target") ? (
						<Badge kind="warn">
							{systemMove?.state === "way-back"
								? "Newer system disk"
								: "New system disk (move in progress)"}
						</Badge>
					) : null}
					{drive.use.includes("encrypting") ? (
						<Badge kind="warn">Being encrypted</Badge>
					) : null}
					{unused ? <Badge kind="outline">Not in use</Badge> : null}
				</div>
			}
		>
			<div className="dsk-drive">
				{health ? (
					<>
						<HealthNotice view={health.view} explained={false} />
						<DriveTiles view={health.view} box={health.box} chart />
						<WhyLine
							view={health.view}
							box={health.box}
							onRating={health.onRating}
						/>
					</>
				) : null}
				<p className={drive.changeable ? "dsk-lock dim" : "dsk-lock"}>
					<Icon name={drive.changeable ? "unlock" : "lock"} size="sm" />
					<span>{drive.lockedReason ?? "Can be changed"}</span>
				</p>
				{noMedium ? null : (
					<>
						<PartitionBar drive={drive} />
						{drive.partitions.length > 0 ? (
							<PartitionTable
								drive={drive}
								actions={
									handle || drive.changeable
										? {
												runner,
												onFormat: (target) =>
													setDialog({ kind: "format", target }),
											}
										: null
								}
							/>
						) : (
							<p className="dim dsk-note">
								{drive.table === null
									? "This drive has no partition table."
									: "This drive has no partition."}
							</p>
						)}
					</>
				)}
				{handle && anyMounted ? (
					<p className="dim dsk-note">
						Unmount every partition before you format or partition the drive.
					</p>
				) : null}
				{erasable ? (
					<div className="dsk-actions row g8 wrap-f">
						<Button
							variant="danger"
							{...lock(runner)}
							aria-label={`Erase the old system disk ${deviceName(drive.path)}`}
							onClick={() => setDialog({ kind: "erase-old" })}
						>
							Erase the old system disk…
						</Button>
					</div>
				) : null}
				{health || handle || drive.changeable ? (
					<div className="dsk-actions row g8 wrap-f">
						{health ? (
							<Button
								icon="activity"
								aria-haspopup="dialog"
								onClick={health.onDetails}
							>
								Health details
							</Button>
						) : null}
						{handle ? (
							<Button
								loading={runner.busy === `eject:${drive.id}`}
								{...lock(runner)}
								aria-label={`Eject ${deviceName(drive.path)}`}
								onClick={() =>
									void runner.run(
										`eject:${drive.id}`,
										{
											busy: `Ejecting ${deviceName(drive.path)}…`,
											failed: `Could not eject ${deviceName(drive.path)}`,
											done: () =>
												`Safe to unplug ${driveTitle(drive)} (${deviceName(drive.path)})`,
										},
										() =>
											trpcClient.disk.drive.eject.mutate({
												driveId: drive.id,
												expect: driveLayoutDigest(drive),
											}),
									)
								}
							>
								Eject
							</Button>
						) : null}
						{drive.changeable ? (
							<>
								{onSetUp ? (
									<Button
										variant="primary"
										icon="hard-drive"
										{...lock(runner)}
										aria-label={`Set up ${deviceName(drive.path)} as data disk`}
										onClick={onSetUp}
									>
										Set up as data disk…
									</Button>
								) : null}
								<Button
									variant="danger"
									{...lock(runner)}
									aria-label={`Format ${deviceName(drive.path)}`}
									onClick={() => setDialog({ kind: "format" })}
								>
									Format…
								</Button>
								<Button
									variant="danger"
									{...lock(runner)}
									aria-label={`Partition ${deviceName(drive.path)}`}
									onClick={() => setDialog({ kind: "partition" })}
								>
									Partition…
								</Button>
							</>
						) : null}
					</div>
				) : null}
			</div>
			{dialog?.kind === "format" ? (
				<FormatDialog
					drive={drive}
					{...(dialog.target ? { target: dialog.target } : {})}
					formats={formats}
					runner={runner}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog?.kind === "erase-old" ? (
				<EraseOldDiskDialog drive={drive} onClose={() => setDialog(null)} />
			) : null}
			{dialog?.kind === "partition" ? (
				<PartitionDialog
					drive={drive}
					formats={formats}
					runner={runner}
					onClose={() => setDialog(null)}
				/>
			) : null}
		</Card>
	);
}
