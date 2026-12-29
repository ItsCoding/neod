import { type DiskScanInfo, diskHref, type Filesystem } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import { errorText, timeAgo } from "@/features/settings/format";
import { formatClock, formatDateTime } from "@/lib/format";
import { DiskPage } from "./DiskPage";
import { formatSize, usageKind } from "./format";
import {
	useFilesystems,
	useScanActions,
	useScanLive,
	useScanStatus,
} from "./queries";
import { ScanEnded, ScanProgress } from "./ScanProgress";
import {
	DiskAway,
	type DiskBox,
	DiskBoxSwitch,
	noScanYet,
	notScannable,
	OtherScans,
	useDiskBox,
} from "./useDiskBox";

/** How a root's last scan ended, in words. */
export function scanText(last: DiskScanInfo | null | undefined): string {
	if (!last) return "Not scanned yet";
	if (last.state === "running") return "Scanning now";
	const when = timeAgo(last.finishedAt ?? last.startedAt);
	if (last.state === "failed") return `The scan ${when} failed`;
	if (last.state === "incomplete") return `Scanned ${when}, not finished`;
	return `Scanned ${when}`;
}

/** The bar of one file system: used and free, the percentage, and the colour at 85 and 95 percent. */
export function FilesystemBar({ fs }: { fs: Filesystem }) {
	const kind = usageKind(fs.usedPercent);
	return (
		<Progress
			value={fs.usedPercent}
			kind={kind}
			ariaLabel={`${fs.mount} is ${fs.usedPercent} percent full`}
			label={fs.mount}
			right={`${formatSize(fs.usedBytes)} of ${formatSize(fs.sizeBytes)} used · ${formatSize(fs.freeBytes)} free · ${fs.usedPercent} %`}
		/>
	);
}

/** `box`: the computer the address names. */
export function OverviewPage({ box }: { box?: string }) {
	const shown = useDiskBox(box);
	if (shown.pending)
		return (
			<DiskPage current="overview">
				<Skeleton kind="rows" lines={3} />
			</DiskPage>
		);
	// keyed: nothing the page holds of one computer is there when another is shown
	return <Overview key={shown.box} shown={shown} />;
}

function Overview({ shown }: { shown: DiskBox }) {
	const { box, view } = shown;
	const filesystems = useFilesystems(box);
	const status = useScanStatus(box);
	const { start, stop } = useScanActions(box);
	const off = notScannable(view);
	const asOf = status.data?.box?.asOf ?? null;
	const live = useScanLive(start, status);
	const running = live.running;
	const lastOf = (root: string) =>
		status.data?.roots.find((r) => r.root === root)?.last ?? null;
	const failure = start.error ?? stop.error;
	const hasLocal = filesystems.data?.some((f) => f.kind === "local") ?? false;
	return (
		<DiskPage
			current="overview"
			boxes={
				<DiskBoxSwitch
					shown={shown}
					hrefOf={(next) => diskHref(undefined, undefined, next)}
				/>
			}
			actions={
				running ? (
					<Button
						icon="stop"
						onClick={() => stop.mutate()}
						loading={stop.isPending}
					>
						Stop scan
					</Button>
				) : (
					<Button
						variant="primary"
						icon="refresh"
						onClick={() => start.mutate(undefined)}
						loading={start.isPending || live.starting}
						disabled={off === undefined && !hasLocal}
						disabledReason={
							off ??
							(filesystems.isSuccess && !hasLocal
								? "There is no local disk to scan."
								: undefined)
						}
					>
						Scan now
					</Button>
				)
			}
		>
			<div className="dsk-stack">
				<DiskAway view={view} />
				{failure ? (
					<Banner kind="error" title="Could not change the scan">
						{errorText(failure)}
					</Banner>
				) : null}
				{running || live.starting ? (
					<ScanProgress
						job={running}
						note="The scan runs at the lowest priority and may take a while; you can leave this page."
					/>
				) : live.ended ? (
					<ScanEnded job={live.ended} />
				) : null}
				<OtherScans others={status.data?.others} shown={shown} />
				{off && asOf !== null && (filesystems.data?.length ?? 0) > 0 ? (
					<p className="dim dsk-note">As of {formatDateTime(asOf)}</p>
				) : null}
				{filesystems.isPending ? (
					<Skeleton kind="rows" lines={3} />
				) : filesystems.isError ? (
					<Banner kind="error" title="Could not read the disks">
						{errorText(filesystems.error)}
					</Banner>
				) : filesystems.data.length === 0 ? (
					<Empty
						icon="hard-drive"
						title={view ? "No disks known yet" : "No file system found"}
						text={
							view
								? off
									? `Nothing is known of the disks of ${view.name} yet. They are listed once it is on.`
									: `${view.name} has not said yet which disks it has. This takes up to a minute.`
								: "neod could not list the mounted file systems of this host."
						}
					/>
				) : (
					<ul className="dsk-fs" aria-label="File systems">
						{filesystems.data.map((fs) => {
							const last = lastOf(fs.mount);
							return (
								<li key={fs.mount}>
									<Card>
										<FilesystemBar fs={fs} />
										<div className="dsk-fs-meta">
											<span className="dim">
												{fs.fsType}
												{fs.device ? ` · ${fs.device}` : ""}
											</span>
											{fs.kind === "nas" ? (
												<Badge kind="outline">NAS share</Badge>
											) : null}
											<span
												className={last?.state === "failed" ? "bad-t" : "dim"}
											>
												{!last && view && off
													? noScanYet(view)
													: scanText(last)}
											</span>
											<span className="dsk-fs-act">
												{last && last.state !== "failed" ? (
													<NavLink
														className="btn-link"
														href={diskHref(fs.mount, undefined, box)}
													>
														See what uses the space
													</NavLink>
												) : null}
												{fs.kind === "nas" || (view && !off) ? (
													<Button
														size="sm"
														aria-label={
															fs.kind === "nas" ? undefined : `Scan ${fs.mount}`
														}
														onClick={() => start.mutate(fs.mount)}
														loading={
															(start.isPending || live.starting) &&
															start.variables === fs.mount
														}
														disabledReason={
															running !== null ||
															((start.isPending || live.starting) &&
																start.variables !== fs.mount)
																? "A scan is already running."
																: undefined
														}
													>
														{fs.kind === "nas"
															? "Scan this share"
															: "Scan this disk"}
													</Button>
												) : null}
											</span>
										</div>
										{last?.state === "failed" && last.error ? (
											<p className="bad-t dsk-fs-err">{last.error}</p>
										) : null}
									</Card>
								</li>
							);
						})}
					</ul>
				)}
				<p className="dim dsk-note">
					{view
						? `Every disk of ${view.name} is scanned at ${formatClock("04:00")} when it is on, and when you press Scan now. neod does not wake it for a scan.`
						: `Every local disk is scanned at ${formatClock("04:00")} and when you press Scan now. NAS shares are scanned only when you ask.`}{" "}
					The last 30 scans of each are kept to show what grew.
				</p>
			</div>
		</DiskPage>
	);
}
