import { diskHref } from "@neo/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, Select } from "@/components/ui/fields";
import { Refreshing } from "@/components/ui/refreshing";
import { Segmented } from "@/components/ui/segmented";
import { filesHref } from "@/features/files/href";
import { errorText, timeAgo } from "@/features/settings/format";
import { neoCode } from "@/lib/errors";
import { formatClock, formatDateTime } from "@/lib/format";
import { DiskPage } from "../DiskPage";
import { filesCanOpen, formatSize, notCounted, sizeText } from "../format";
import {
	useCompare,
	useDiskNode,
	useFilesystems,
	useLatestScan,
	useOwners,
	useScanActions,
	useScanHistory,
	useScanLive,
	useScanStatus,
} from "../queries";
import { ScanEnded, ScanProgress } from "../ScanProgress";
import {
	DiskAway,
	type DiskBox,
	DiskBoxSwitch,
	noScanYet,
	notScannable,
	OtherScans,
	useDiskBox,
} from "../useDiskBox";
import { breadcrumbs } from "./layout";
import { chartSummary, entriesOf } from "./model";
import { OwnerChips } from "./OwnerChips";
import { SizeTree } from "./SizeTree";
import { Sunburst } from "./Sunburst";
import { TREEMAP_LEVELS, Treemap } from "./Treemap";

export type SpaceViewKind = "treemap" | "sunburst" | "list";
const VIEWS: SpaceViewKind[] = ["treemap", "sunburst", "list"];
const VIEW_KEY = "neo-disk-view";
const NO_GROUPS: string[] = [];

/** The chosen view is remembered on this device; the treemap is the default. */
export function useViewPref(): [SpaceViewKind, (view: SpaceViewKind) => void] {
	const [view, setView] = useState<SpaceViewKind>(() => {
		try {
			const stored = localStorage.getItem(VIEW_KEY);
			return VIEWS.includes(stored as SpaceViewKind)
				? (stored as SpaceViewKind)
				: "treemap";
		} catch {
			return "treemap";
		}
	});
	const choose = (next: SpaceViewKind) => {
		setView(next);
		try {
			localStorage.setItem(VIEW_KEY, next);
		} catch {
			// a browser that keeps nothing still shows the view for this visit
		}
	};
	return [view, choose];
}

const when = (at: number) => formatDateTime(at);

/**
 * The Space view of the computer the address names. A root is a folder of one computer (`/` is there on each), so an address with
 * a root and no computer is this server's, whichever was chosen last.
 */
export function SpacePage({
	root,
	path,
	box,
}: {
	root?: string;
	path?: string;
	box?: string;
}) {
	const shown = useDiskBox(box ?? (root === undefined ? undefined : "local"));
	if (shown.pending)
		return (
			<DiskPage current="space">
				<Skeleton kind="rows" lines={3} />
			</DiskPage>
		);
	// keyed: nothing the page holds of one root is there when another is shown, of this computer or of another
	return (
		<SpaceView
			key={`${shown.box} ${root ?? ""}`}
			shown={shown}
			root={root}
			path={path}
		/>
	);
}

/** The Space view: what uses the space under one folder of one scan, as a treemap, a sunburst or a list. */
function SpaceView({
	shown,
	root: rootParam,
	path: pathParam,
}: {
	shown: DiskBox;
	root?: string;
	path?: string;
}) {
	const go = useGo();
	const [view, setView] = useViewPref();
	const { box, view: far } = shown;
	const off = notScannable(far);
	const filesystems = useFilesystems(box);
	const status = useScanStatus(box);
	const { start, stop } = useScanActions(box);
	const live = useScanLive(start, status);
	const roots = filesystems.data ?? [];
	const root =
		rootParam ??
		(
			roots.find((r) => r.mount === "/") ??
			roots.find((r) => r.kind === "local") ??
			roots[0]
		)?.mount;
	const path = pathParam ?? root;
	const rootFs = roots.find((r) => r.mount === root);
	const rootKind = rootFs?.kind ?? "local";
	const latest = useLatestScan(box, root);
	const history = useScanHistory(box, root);
	const scan = latest.data ?? undefined;
	// What the file system uses and the scan did not find, said once at the top of the disk (a folder inside has no such figure).
	// Only for a local disk (a NAS volume holds other shares too), only for a scan that finished and is the last one of the root
	// (an unfinished walk, or one that is out of date while a newer one runs or failed, would blame the wrong thing).
	const lastRun = status.data?.roots.find((r) => r.root === root)?.last;
	const gap =
		scan &&
		rootFs &&
		rootKind === "local" &&
		path === root &&
		scan.state === "done" &&
		!live.running &&
		!live.starting &&
		(!lastRun || lastRun.id === scan.id)
			? notCounted(rootFs.usedBytes, scan.totalDisk)
			: 0;

	// the sunburst draws 4 rings, the treemap TREEMAP_LEVELS levels, the tree asks for a folder when it is opened
	const depth =
		view === "sunburst" ? 4 : view === "treemap" ? TREEMAP_LEVELS : 1;
	const node = useDiskNode(scan?.id, path, depth);

	// growth against an earlier scan: the one before the latest unless another is chosen
	const [choice, setChoice] = useState<string>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new root starts from the default comparison
	useEffect(() => setChoice(undefined), [root]);
	const earlier = (history.data ?? []).filter((h) => h.id !== scan?.id);
	const fromId =
		choice === "none"
			? undefined
			: choice !== undefined
				? Number(choice)
				: earlier[0]?.id;
	const compare = useCompare(box, root, fromId, scan?.id, path);

	const entries = useMemo(
		() =>
			node.data && path ? entriesOf(node.data.node, path, compare.data) : [],
		[node.data, path, compare.data],
	);
	// the folders the treemap draws as groups: who uses them is asked once, with the rest (never per hover)
	// each list belongs to the folder whose treemap drew it: the first render of another folder does not use it
	const [drawn, setDrawn] = useState<{ path?: string; list: string[] }>({
		list: [],
	});
	const groups = drawn.path === path ? drawn.list : NO_GROUPS;
	const setGroups = useCallback(
		(list: string[]) => setDrawn({ path, list }),
		[path],
	);
	const ownerPaths = useMemo(
		() =>
			[
				...new Set([
					...(path ? [path] : []),
					...entries.flatMap((e) => (e.path ? [e.path] : [])),
					...(view === "treemap" ? groups : []),
				]),
			].slice(0, 100),
		[path, entries, groups, view],
	);
	const owners = useOwners(box, ownerPaths);

	const running = live.running;
	const hrefOf = (to: string) =>
		root ? diskHref(root, to, box) : "/disk/space";
	const open = (to: string) => go(hrefOf(to));
	const scanLabel = rootKind === "nas" ? "Scan this share" : "Scan now";
	const scanButton = running ? (
		<Button icon="stop" onClick={() => stop.mutate()} loading={stop.isPending}>
			Stop scan
		</Button>
	) : (
		<Button
			variant="primary"
			icon="refresh"
			onClick={() => start.mutate(rootKind === "nas" ? root : undefined)}
			loading={start.isPending || live.starting}
			disabled={off === undefined && root === undefined}
			disabledReason={off}
		>
			{scanLabel}
		</Button>
	);

	const failure = start.error ?? stop.error;
	const nodeMissing = node.isError && neoCode(node.error) === "NOT_FOUND";

	return (
		<DiskPage
			current="space"
			actions={scanButton}
			boxes={
				<DiskBoxSwitch
					shown={shown}
					// the roots of the other computer are its own: it starts with its `/`
					hrefOf={(next) =>
						next === "local" ? "/disk/space" : `/disk/space?box=${next}`
					}
				/>
			}
		>
			<div className="dsk-stack">
				<DiskAway view={far} />
				{failure ? (
					<Banner kind="error" title="Could not change the scan">
						{errorText(failure)}
					</Banner>
				) : null}
				{running || live.starting ? (
					<ScanProgress
						job={running}
						note="The picture updates when the scan is done."
					/>
				) : live.ended ? (
					<ScanEnded job={live.ended} />
				) : null}
				<OtherScans others={status.data?.others} shown={shown} />
				{filesystems.isPending ? (
					<Skeleton kind="rows" lines={3} />
				) : filesystems.isError ? (
					<Banner kind="error" title="Could not read the disks">
						{errorText(filesystems.error)}
					</Banner>
				) : roots.length === 0 && !rootParam ? (
					<Empty
						icon="hard-drive"
						title={far ? "No disks known yet" : "No file system found"}
						text={
							far
								? off
									? `Nothing is known of the disks of ${far.name} yet. They are listed once it is on.`
									: `${far.name} has not said yet which disks it has. This takes up to a minute.`
								: "neod could not list the mounted file systems of this host."
						}
					/>
				) : (
					<>
						<div className="dsk-toolbar">
							<Field label="Disk" htmlFor="dsk-root" className="dsk-tool">
								<Select
									id="dsk-root"
									value={root ?? ""}
									onChange={(event) =>
										go(diskHref(event.target.value, undefined, box))
									}
									options={[
										...(root && !roots.some((r) => r.mount === root)
											? [{ value: root, label: root }]
											: []),
										...roots.map((r) => ({
											value: r.mount,
											label:
												r.kind === "nas" ? `${r.mount} (NAS share)` : r.mount,
										})),
									]}
								/>
							</Field>
							<Segmented
								label="View"
								value={view}
								onValueChange={(next) => setView(next as SpaceViewKind)}
								options={[
									{ value: "treemap", label: "Treemap", icon: "grid" },
									{ value: "sunburst", label: "Sunburst", icon: "circle-dot" },
									{ value: "list", label: "List", icon: "list" },
								]}
							/>
							{earlier.length > 0 ? (
								<Field
									label="Growth since"
									htmlFor="dsk-compare"
									className="dsk-tool"
								>
									<Select
										id="dsk-compare"
										value={fromId === undefined ? "none" : String(fromId)}
										onChange={(event) => setChoice(event.target.value)}
										options={[
											{ value: "none", label: "No comparison" },
											...earlier.map((h) => ({
												value: String(h.id),
												label: when(h.finishedAt),
											})),
										]}
									/>
								</Field>
							) : null}
						</div>
						{latest.isPending ? (
							<Skeleton kind="rows" lines={4} />
						) : latest.isError ? (
							<Banner kind="error" title="Could not read the scan">
								{errorText(latest.error)}
							</Banner>
						) : !scan || !root || !path ? (
							<Empty
								icon="hard-drive"
								title={`${root ?? "This disk"} has not been scanned yet`}
								text={
									rootKind === "nas"
										? "A NAS share is scanned only when you ask. It can take a long time on a big share."
										: far && off
											? noScanYet(far)
											: `Every local disk is scanned at ${formatClock("04:00")}. You can start a scan now.`
								}
								actions={scanButton}
							/>
						) : (
							<>
								<nav className="dsk-crumbs" aria-label="Folder">
									<ol>
										{breadcrumbs(root, path).map((crumb, index, all) => (
											<li key={crumb.path}>
												{index === all.length - 1 ? (
													<span aria-current="page">{crumb.name}</span>
												) : (
													<NavLink href={hrefOf(crumb.path)}>
														{crumb.name}
													</NavLink>
												)}
												{index < all.length - 1 ? (
													<Icon name="chevron-right" size="xs" />
												) : null}
											</li>
										))}
									</ol>
								</nav>
								<p className="dsk-info dim">
									{node.data
										? `${sizeText(node.data.node.disk, node.data.node.size)} in ${path}. `
										: ""}
									Scan of {root}:{" "}
									{scan.finishedAt
										? off
											? when(scan.finishedAt)
											: timeAgo(scan.finishedAt)
										: "running"}
									, {sizeText(scan.totalDisk, scan.totalSize)}, {scan.files}{" "}
									files, {scan.dirs} folders.
								</p>
								{scan.state === "incomplete" ? (
									<Banner kind="warn" title="This scan did not finish">
										It was stopped or ran out of time, so the sizes are what it
										had seen until then.
									</Banner>
								) : null}
								{scan.unreadable > 0 ? (
									<Banner kind="warn" title="Some folders could not be read">
										{scan.unreadable} folder{scan.unreadable === 1 ? "" : "s"}{" "}
										could not be read (permission denied), so their size is
										missing here.
									</Banner>
								) : null}
								{gap > 0 ? (
									<Banner
										kind="info"
										title={`Not counted by the scan: ${formatSize(gap)}`}
									>
										{root} uses {formatSize(rootFs?.usedBytes ?? 0)}, the scan
										found {formatSize(scan.totalDisk)}.{" "}
										{scan.skipped.length > 0
											? `It does not enter these folders, which are on another device or file system: ${scan.skipped.join(", ")}. `
											: ""}
										Part of the gap is the file system's own overhead (journal,
										metadata, blocks kept for root).
									</Banner>
								) : null}
								{nodeMissing ? (
									<Banner kind="warn" title="That folder is not in this scan">
										<NavLink href={diskHref(root, undefined, box)}>
											Back to {root}
										</NavLink>
									</Banner>
								) : node.isError ? (
									<Banner kind="error" title="Could not read the folder">
										{errorText(node.error)}
									</Banner>
								) : node.isPending ? (
									<Skeleton kind="rows" lines={4} />
								) : (
									// The owners of the new folder load behind the kept ones of the last folder (P-22).
									<Refreshing active={owners.isPlaceholderData}>
										<div className="dsk-folder">
											<OwnerChips owners={owners.data?.[path]} limit={6} />
											{far && off ? (
												<span className="dim">
													Who uses it is not known while {far.name} is{" "}
													{far.state === "away"
														? "offline"
														: "on another release"}
													.
												</span>
											) : null}
											{/* Files shows this server's folders */}
											{!far && filesCanOpen(path) ? (
												<NavLink
													className="btn-link"
													href={filesHref(path, undefined)}
													aria-label={`Open ${path} in Files`}
												>
													Open in Files
												</NavLink>
											) : null}
										</div>
										<div
											className={
												view === "list" ? "dsk-main is-list" : "dsk-main"
											}
										>
											{view === "treemap" ? (
												<Treemap
													node={node.data.node}
													path={path}
													entries={entries}
													rootDisk={scan.totalDisk}
													owners={owners.data}
													onCells={setGroups}
													summary={chartSummary(
														"Treemap",
														path,
														node.data.node,
														entries,
													)}
													onOpen={open}
												/>
											) : view === "sunburst" ? (
												<Sunburst
													node={node.data.node}
													path={path}
													rootDisk={scan.totalDisk}
													owners={owners.data}
													summary={chartSummary(
														"Sunburst",
														path,
														node.data.node,
														entries,
													)}
													onOpen={open}
												/>
											) : null}
											<SizeTree
												scanId={scan.id}
												path={path}
												entries={entries}
												total={node.data.node.disk}
												rootDisk={scan.totalDisk}
												label={`Biggest items in ${path}`}
												owners={owners.data}
												comparing={fromId !== undefined}
												inFiles={far === null}
												hrefOf={hrefOf}
												onOpen={open}
											/>
										</div>
									</Refreshing>
								)}
							</>
						)}
					</>
				)}
			</div>
		</DiskPage>
	);
}
