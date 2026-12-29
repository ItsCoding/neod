import {
	type DataDiskView,
	type Drive,
	type DriveHealthView,
	driveHref,
	type ListedDrive,
} from "@neo/shared";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { colourMark } from "@/components/colour";
import { NavLink, useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Empty, EmptyLine, Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { Progress } from "@/components/ui/progress";
import { errorText } from "@/features/settings/format";
import { useFeatures } from "@/lib/features";
import { useHostInfo } from "@/lib/host";
import { DiskPage } from "../DiskPage";
import {
	DataDisksSection,
	useDataDriveIds,
} from "../data-disks/DataDisksSection";
import { DisksNotifyCard } from "../data-disks/DisksNotifyCard";
import { SetUpDialog } from "../data-disks/SetUpDialog";
import { formatSize, usageKind } from "../format";
import { useFilesystems } from "../queries";
import { BoxDriveCard } from "./BoxDriveCard";
import { DockerStoreSection } from "./DockerStoreSection";
import { DriveCard } from "./DriveCard";
import { DriveSheet } from "./DriveSheet";
import { deviceName } from "./format";
import { whenText } from "./health-format";
import type { HealthBox } from "./health-parts";
import { useDriveHealth } from "./health-queries";
import { useDrives } from "./queries";
import { RatingDialog } from "./RatingDialog";

/** The NAS shares that are mounted now, with their space; adding and removing them is on the NAS shares page. */
function NasShares() {
	const features = useFeatures();
	const filesystems = useFilesystems();
	const canManage = features?.includes("settings.storage") ?? false;
	const shares = (filesystems.data ?? []).filter((fs) => fs.kind === "nas");
	return (
		<section aria-label="NAS shares">
			<SectionHead
				title="NAS shares"
				count={filesystems.isSuccess ? shares.length : undefined}
				actions={
					canManage ? (
						<NavLink className="btn-link" href="/disk/nas">
							Manage NAS shares
						</NavLink>
					) : undefined
				}
			/>
			{filesystems.isPending ? (
				<Skeleton kind="rows" lines={1} />
			) : filesystems.isError ? (
				<Banner kind="error" title="Could not read the NAS shares">
					{errorText(filesystems.error)}
				</Banner>
			) : shares.length === 0 ? (
				<EmptyLine>No NAS share is mounted.</EmptyLine>
			) : (
				<ul className="dsk-fs" aria-label="Mounted NAS shares">
					{shares.map((fs) => (
						<li key={fs.mount}>
							<Card>
								<Progress
									value={fs.usedPercent}
									kind={usageKind(fs.usedPercent)}
									ariaLabel={`${fs.mount} is ${fs.usedPercent} percent full`}
									label={fs.mount}
									right={`${formatSize(fs.usedBytes)} of ${formatSize(fs.sizeBytes)} used · ${fs.usedPercent} %`}
								/>
								<div className="dsk-fs-meta">
									<span className="dim">
										{fs.fsType}
										{fs.device ? ` · ${fs.device}` : ""}
									</span>
									<Badge kind="outline">NAS share</Badge>
								</div>
							</Card>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

/** The heading of a computer's drives: its colour, its name and how many. Only where there is more than one computer. */
function BoxHead({ box, count }: { box: HealthBox; count: number }) {
	return (
		<div className="sh">
			<h2>
				<span
					className="bx-dot"
					aria-hidden="true"
					{...colourMark(box.color)}
				/>
				{box.name}
				<span className="count">{count}</span>
				{box.box === "local" ? <small>This box</small> : null}
			</h2>
		</div>
	);
}

/** The drive an address names (`/disk/drives/<box>/<key>`). */
export interface OpenDrive {
	box: string;
	key: string;
}

interface Opening {
	onDetails: (view: DriveHealthView) => void;
	onRating: (view: DriveHealthView) => void;
}

/** Another computer's drives: what it said last, with a note while it does not answer or cannot read health. */
function BoxSection({
	box,
	views,
	onDetails,
	onRating,
}: {
	box: HealthBox;
	views: DriveHealthView[];
} & Opening) {
	const timeZone = useHostInfo().data?.timeZone;
	const away = box.away;
	return (
		<section aria-label={`Drives on ${box.name}`}>
			<BoxHead box={box} count={views.length} />
			{away ? (
				<Banner
					kind="warn"
					title={`${box.name} is ${away.why === "offline" ? "offline" : "being updated"}`}
				>
					{away.lastAt === null
						? "neod has not heard from it yet."
						: `These are its values from ${whenText(away.lastAt, timeZone).replace(/^on /, "")}. They update when it answers again.`}
				</Banner>
			) : null}
			{box.noTool ? (
				<Banner kind="warn" title={`${box.name} cannot read drive health`}>
					{`The tool for it (smartmontools) is not installed there. Run the neod installer on ${box.name} again. neod still counts what is written.`}
				</Banner>
			) : null}
			{views.length === 0 ? (
				<EmptyLine>neod has not read its drives yet.</EmptyLine>
			) : (
				<ul className="dsk-fs" aria-label={`${box.name}'s drives`}>
					{views.map((view) => (
						<li key={view.key}>
							<BoxDriveCard
								view={view}
								box={box}
								onDetails={() => onDetails(view)}
								onRating={() => onRating(view)}
							/>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

/**
 * A dialog of a window has no trigger element to give the focus back to: the button that opened it is remembered and gets it
 * once the dialog is gone (and the window's content is no longer inert).
 */
function useFocusReturn(open: boolean) {
	const opener = useRef<HTMLElement | null>(null);
	const was = useRef(open);
	useEffect(() => {
		if (was.current && !open) {
			const element = opener.current;
			opener.current = null;
			if (element) setTimeout(() => element.isConnected && element.focus(), 0);
		}
		was.current = open;
	}, [open]);
	/** Call while the button that opens has the focus. */
	return () => {
		opener.current =
			document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
	};
}

/**
 * Disk > Drives: the drives of every computer, one card each with its health and what is on it, then the NAS shares. This
 * box's cards come from the drive list (and change drives); the health, and the other boxes, from `disk.health`. Either can
 * fail without hiding the other.
 */
export function DrivesPage({ open }: { open?: OpenDrive }) {
	const drives = useDrives();
	const health = useDriveHealth();
	const dataDrives = useDataDriveIds();
	const go = useGo();
	const router = useRouter({ warn: false });
	/** The sheet was opened from this page: closing it goes back, so "back" does not open it again. */
	const openedHere = useRef(false);
	const [rating, setRating] = useState<OpenDrive | null>(null);
	/** The drive that is being set up as a data disk, as it was when the owner began: its card changes while that runs. */
	const [settingUp, setSettingUp] = useState<{
		drive: Drive;
		unfinished?: DataDiskView;
	} | null>(null);

	const boxes = health.data?.boxes ?? [];
	const views = health.data?.drives ?? [];
	const local = boxes.find((b) => b.box === "local");
	const others = boxes.filter((b) => b.box !== "local");
	const several = others.length > 0;

	const findView = (of: OpenDrive | null | undefined) =>
		of ? views.find((v) => v.box === of.box && v.key === of.key) : undefined;
	const boxOf = (view: DriveHealthView) =>
		boxes.find((b) => b.box === view.box);

	const found = findView(open);
	// the health keeps the device name of its last round; the drive list knows the one of now
	const live =
		found?.box === "local"
			? drives.data?.drives.find((d) => d.key === found.key)
			: undefined;
	const opened =
		found && live ? { ...found, device: deviceName(live.path) } : found;
	const openedBox = opened ? boxOf(opened) : undefined;
	const rated = findView(rating);

	const fromCard = useFocusReturn(Boolean(opened));
	const fromButton = useFocusReturn(Boolean(rated));
	const details = (view: DriveHealthView) => {
		fromCard();
		openedHere.current = true;
		go(driveHref(view.box, view.key));
	};
	const close = () => {
		if (openedHere.current) router?.history.back();
		else router?.history.replace("/disk/drives");
		openedHere.current = false;
	};
	// before a link of the sheet leads to another app: on the phone this page stays mounted behind it, and its sheet would
	// stay on top
	const leave = () => {
		router?.history.replace("/disk/drives");
		openedHere.current = false;
	};
	const ask = (view: DriveHealthView) => {
		fromButton();
		setRating({ box: view.box, key: view.key });
	};

	// by key, never by device name: two drives may have swapped theirs since the health was read
	const cardHealth = (drive: ListedDrive) => {
		const view = views.find((v) => v.box === "local" && v.key === drive.key);
		return view && local
			? {
					view,
					box: local,
					onDetails: () => details(view),
					onRating: () => ask(view),
				}
			: undefined;
	};

	const plainDrives =
		drives.data?.drives.filter((d) => !dataDrives.has(d.id)) ?? [];

	return (
		<DiskPage current="drives">
			<div className="dsk-sections">
				{health.isError && !health.data ? (
					<Banner kind="warn" title="Could not read the drive health">
						{errorText(health.error)}
					</Banner>
				) : null}
				{open && health.data && !opened ? (
					<Banner kind="info">That drive is not there any more.</Banner>
				) : null}
				<DataDisksSection
					drives={drives.data?.drives ?? []}
					healthOf={cardHealth}
					onSetUp={(drive, unfinished) => setSettingUp({ drive, unfinished })}
				/>
				<section
					aria-label={several && local ? `Drives on ${local.name}` : "Drives"}
				>
					{several && local ? (
						<BoxHead box={local} count={plainDrives.length} />
					) : dataDrives.size > 0 ? (
						<SectionHead title="Other drives" count={plainDrives.length} />
					) : null}
					{drives.isPending ? (
						<Skeleton kind="rows" lines={3} />
					) : drives.isError ? (
						<Banner kind="error" title="Could not read the drives">
							{errorText(drives.error)}
						</Banner>
					) : drives.data.drives.length === 0 ? (
						<Empty
							icon="hard-drive"
							title="No drive found"
							text="neod could not list the drives of this host."
						/>
					) : (
						<ul
							className="dsk-fs"
							aria-label={
								several && local ? `${local.name}'s drives` : "Drives"
							}
						>
							{plainDrives.map((drive) => (
								<li key={drive.id}>
									<DriveCard
										drive={drive}
										formats={drives.data.formats}
										systemMove={drives.data.systemMove}
										health={cardHealth(drive)}
										onSetUp={() => setSettingUp({ drive })}
									/>
								</li>
							))}
						</ul>
					)}
				</section>
				<DockerStoreSection />
				{others.map((box) => (
					<BoxSection
						key={box.box}
						box={box}
						views={views.filter((v) => v.box === box.box)}
						onDetails={details}
						onRating={ask}
					/>
				))}
				<NasShares />
				<DisksNotifyCard />
			</div>
			{opened && openedBox ? (
				<DriveSheet
					key={`${opened.box}/${opened.key}`}
					view={opened}
					box={openedBox}
					onClose={close}
					onRating={() => ask(opened)}
					onLeave={leave}
				/>
			) : null}
			{settingUp ? (
				<SetUpDialog {...settingUp} onClose={() => setSettingUp(null)} />
			) : null}
			{rated ? (
				<RatingDialog
					view={rated}
					boxName={boxOf(rated)?.name ?? ""}
					onClose={() => setRating(null)}
				/>
			) : null}
		</DiskPage>
	);
}
