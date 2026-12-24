import { type Disk, isVmDiskPool, refusalMessage } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { useAccess } from "@/features/access/useAccess";
import { snapshotsKey } from "@/features/machines/detail/queries";
import { formatBytes } from "@/features/machines/format";
import { machineColours } from "@/features/machines/MachineBox";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { errorText } from "@/features/settings/format";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { useWindow } from "@/lib/window";
import { type FilesView, filesAddress } from "../href";
import { FolderState } from "../parts/FolderState";
import { PlaceBanner } from "../parts/PlaceBanner";
import { PlaceSidebar } from "../places";
import { useFilesSidebarSlot } from "../sidebar-slot";
import { VolumeFrame } from "../volumes/frame";
import { boxNameOf, disksAwayText } from "./MachinesNav";
import {
	focusRowNext,
	useMachineDisks,
	useMachineRows,
	useMachinesOn,
	useUnfoldedDisks,
} from "./queries";

/** The Machines app's dialog, loaded only when an export is asked for. */
const ExportDialog = lazy(() =>
	import("@/features/machines/detail/ExportDialog").then((module) => ({
		default: module.ExportDialog,
	})),
);

/** Why this disk cannot be exported, as far as it is known here; the server decides again. */
export function exportRefusal({
	exporting,
	viewOnly,
	disk,
	external,
}: {
	/** `machines.export` is on. */
	exporting: boolean;
	/** The network's sentence where "Virtual machines" is view only. */
	viewOnly: string | undefined;
	disk: Disk;
	/** The machine has an external snapshot. */
	external: boolean;
}): string | undefined {
	if (!exporting) return "Exporting disks is not switched on here.";
	if (viewOnly) return viewOnly;
	if (disk.readonly) return "A read-only disk is not exported.";
	if (!isVmDiskPool(disk.pool) || !disk.volume)
		return "Only disks in the neod machine storage can be exported.";
	if (disk.format !== "qcow2" && disk.format !== "raw")
		return `A disk in the ${disk.format} format cannot be exported.`;
	if (external)
		return "This disk has an external snapshot. Delete it on the machine's page before the disk can be exported.";
	return undefined;
}

const STATE_WORD: Record<string, string> = { stopped: "off" };

/**
 * The page of one disk of a machine (`?target=…&disk=…`): what it is, and "Export disk…". A disk is one large file, so
 * there is no folder to look into and nothing reads it here. The sidebar stays beside it.
 */
export function MachineDiskPlace({ view }: { view: FilesView }) {
	const name = view.target ?? "";
	const target = view.disk ?? "";
	const router = useRouter();
	const host = useAppHost();
	const wide = useWideLayout();
	const win = useWindow();
	const slot = useFilesSidebarSlot(win?.id);
	const sidebarSlot = host?.kind === "window" && wide ? slot : undefined;
	const go = useGo();
	const on = useMachinesOn();
	const { rows, failed } = useMachineRows(on === true);
	const row = rows?.find((r) => r.name === name);
	const boxes = useMachineBoxes(on === true, false);
	const away = row?.offline === true;
	const gone = rows !== undefined && !row;
	const detail = useMachineDisks(
		name,
		!away &&
			!gone &&
			on !== undefined &&
			(on === false || rows !== undefined || failed),
	);
	const disk = detail.data?.disks.find((d) => d.target === target);
	const snapshots = useQuery({
		queryKey: snapshotsKey(name),
		queryFn: () => trpcClient.machines.snapshots.list.query({ name }),
		enabled: disk !== undefined && (detail.data?.snapshotCount ?? 0) > 0,
		retry: false,
	});
	const features = useFeatures();
	const access = useAccess();
	const [exporting, setExporting] = useState(false);
	// after a reload too the sidebar shows which disk this is: its machine is unfolded (and can be folded again)
	const { set: unfold } = useUnfoldedDisks();
	const rowId = row?.id;
	useEffect(() => {
		if (rowId !== undefined) unfold(rowId, true);
	}, [rowId, unfold]);
	useScreen({
		title:
			host?.kind === "phone" ? `${name} ${target}` : `Files: ${name} ${target}`,
	});

	const show = (to: Omit<FilesView, "instance">) =>
		router.history.replace(filesAddress({ instance: view.instance, ...to }));
	const back = () => {
		if (row) focusRowNext(win?.id ?? "", row.id);
		show({});
	};
	const openFiles = () => show({ target: name });
	const openMachine = () => go(`/machines/${name}`);

	const state = row?.state ?? detail.data?.state;
	const running = state === "running";
	const colour = row
		? machineColours(boxes, rows ?? [])({ box: row.box, color: row.color })
		: undefined;
	const box = row ? boxNameOf(boxes, row.box) : "The other server";

	const files = running ? (
		<Button size="sm" icon="folder" onClick={openFiles}>
			Open its files
		</Button>
	) : null;
	const machine = (
		<Button size="sm" icon="external-link" onClick={openMachine}>
			Open the machine
		</Button>
	);

	const problem = (title: string, text?: string, actions?: ReactNode) => (
		<FolderState state="error" title={title} text={text} actions={actions} />
	);

	const body = () => {
		if (gone) return problem(`There is no machine called ${name}`);
		if (away)
			return problem(
				`${box} is away`,
				disksAwayText(box),
				<>
					{files}
					{machine}
				</>,
			);
		if (!detail.data) {
			if (!detail.isError) return <FolderState state="loading" />;
			return problem(
				`Cannot show the disks of ${name}`,
				errorText(detail.error),
				<Button size="sm" icon="refresh" onClick={() => void detail.refetch()}>
					Try again
				</Button>,
			);
		}
		if (!disk)
			return problem(
				`${name} has no disk ${target}`,
				"It may have been removed.",
				<>
					{files}
					{machine}
				</>,
			);
		const refusal = exportRefusal({
			exporting: features?.includes("machines.export") === true,
			viewOnly:
				access?.levels?.machines === "view" && access.network
					? refusalMessage("machines", access.network, "view")
					: undefined,
			disk,
			external: snapshots.data?.some((s) => s.kind === "external") === true,
		});
		// with snapshots, whether one is external is not known until their list is there
		const looking = detail.data.snapshotCount > 0 && snapshots.isPending;
		const where =
			row && row.box !== "local" ? `used on ${box}` : "used on this server";
		return (
			<div className="fb-state fg-disk-page">
				<Empty
					icon="hard-drive"
					title={`${name} · disk ${target}`}
					actions={
						<>
							{refusal ? null : (
								<Button
									size="sm"
									icon="download"
									loading={looking}
									onClick={() => setExporting(true)}
								>
									Export disk…
								</Button>
							)}
							{files}
							{machine}
						</>
					}
				>
					<p>
						{`${formatBytes(disk.capacityBytes)} disk, ${formatBytes(disk.allocationBytes)} ${where} · ${disk.format}`}
					</p>
					<p className="fg-path">{disk.path}</p>
					<p>
						{refusal ??
							`A disk is one large file, not a folder. Export makes a safe copy to download${running ? ", also while the machine runs" : ""}.`}
					</p>
				</Empty>
			</div>
		);
	};

	return (
		<>
			<VolumeFrame
				refusal="A disk cannot be changed here."
				banner={
					<PlaceBanner
						label="Machine"
						mark={
							colour ? (
								<i className="bx-dot" {...colourMark(colour)} />
							) : (
								<Icon name="monitor" size="sm" className="fb-remote-ico" />
							)
						}
						name={name}
						line={state ? `machine · ${STATE_WORD[state] ?? state}` : "machine"}
					>
						<Button size="sm" icon="arrow-left" onClick={back}>
							Back to your files
						</Button>
					</PlaceBanner>
				}
				crumbs={{
					path: "/",
					root: "/",
					rootLabel: `disk ${target}`,
					before: [{ label: name, onClick: openFiles }],
					onOpen: () => {},
				}}
				onRefresh={() => {
					void detail.refetch();
					if (snapshots.data) void snapshots.refetch();
				}}
			>
				{body()}
			</VolumeFrame>
			{exporting && detail.data ? (
				<Suspense fallback={null}>
					<ExportDialog
						machine={detail.data}
						disk={target}
						onClose={() => setExporting(false)}
					/>
				</Suspense>
			) : null}
			{sidebarSlot
				? createPortal(
						<PlaceSidebar
							onOpen={(path) => show({ path })}
							onServer={(server) => show({ server })}
						/>,
						sidebarSlot,
					)
				: null}
		</>
	);
}
