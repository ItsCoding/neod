import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Empty, EmptyLine, Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { Progress } from "@/components/ui/progress";
import { errorText } from "@/features/settings/format";
import { useFeatures } from "@/lib/features";
import { DiskPage } from "../DiskPage";
import { formatSize, usageKind } from "../format";
import { useFilesystems } from "../queries";
import { DriveCard } from "./DriveCard";
import { useDrives } from "./queries";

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

/**
 * Disk > Drives (read only): one card per physical drive, the removable ones in a group of their own that shows while one is
 * plugged in, the NAS shares below. Mount, format and the other changes come with the drive operations.
 */
export function DrivesPage() {
	const drives = useDrives();
	const internal = drives.data?.drives.filter((d) => !d.removable) ?? [];
	const removable = drives.data?.drives.filter((d) => d.removable) ?? [];
	return (
		<DiskPage current="drives">
			<div className="dsk-sections">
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
					<>
						<section aria-label="Drives">
							<SectionHead title="Drives" count={internal.length} />
							{internal.length === 0 ? (
								<EmptyLine>No internal drive found.</EmptyLine>
							) : (
								<ul className="dsk-fs" aria-label="Internal drives">
									{internal.map((drive) => (
										<li key={drive.id}>
											<DriveCard
												drive={drive}
												formats={drives.data?.formats}
												systemMove={drives.data?.systemMove}
											/>
										</li>
									))}
								</ul>
							)}
						</section>
						{removable.length > 0 ? (
							<section aria-label="Removable">
								<SectionHead
									title="Removable"
									count={removable.length}
									desc="USB sticks, disks and cards that are plugged in now."
								/>
								<ul className="dsk-fs" aria-label="Removable drives">
									{removable.map((drive) => (
										<li key={drive.id}>
											<DriveCard
												drive={drive}
												formats={drives.data?.formats}
												systemMove={drives.data?.systemMove}
											/>
										</li>
									))}
								</ul>
							</section>
						) : null}
					</>
				)}
				<NasShares />
			</div>
		</DiskPage>
	);
}
