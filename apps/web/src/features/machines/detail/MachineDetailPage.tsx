import type { Machine, MachineDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { createContext, type ReactNode, useContext, useState } from "react";
import { DONE, NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { PageHeader } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { Tabs } from "@/components/ui/tabs";
import { useSettleMove } from "@/features/home/SettleMoveDialog";
import { useReplace } from "@/features/machines/chrome";
import { CloneDialog } from "@/features/machines/detail/CloneDialog";
import { DeleteDialog } from "@/features/machines/detail/DeleteDialog";
import { DetailHeader } from "@/features/machines/detail/DetailHeader";
import { ExportDialog } from "@/features/machines/detail/ExportDialog";
import { FirstStartNotice } from "@/features/machines/detail/FirstStartNotice";
import { MakeImageDialog } from "@/features/machines/detail/MakeImageDialog";
import {
	useFeatureIds,
	useMachineDetail,
} from "@/features/machines/detail/queries";
import { RenameDialog } from "@/features/machines/detail/RenameDialog";
import { stateKind, stateLabel } from "@/features/machines/format";
import { machineColours } from "@/features/machines/MachineBox";
import { MoveNotices } from "@/features/machines/move/MoveNotices";
import { type Moves, useMoves } from "@/features/machines/move/useMoves";
import { machinesKey } from "@/features/machines/queries";
import { useMachines } from "@/features/machines/useMachines";
import { useWideLayout } from "@/features/native/app-host";
import { neoCode } from "@/lib/errors";
import type { FeatureId } from "@/lib/trpc";

export type DetailTabId =
	| "overview"
	| "console"
	| "hardware"
	| "publishing"
	| "snapshots"
	| "backups"
	| "logs";

/**
 * One tab of the machine detail. Later cards add tabs to the list the route passes (Console, Snapshots, Logs);
 * the page itself does not change. `attention` shows the red dot.
 */
export type DetailTab = {
	id: DetailTabId;
	label: string;
	render: (machine: MachineDetail) => ReactNode;
	attention?: (machine: MachineDetail) => boolean;
	/** A number badge on the tab (the Snapshots count); nothing for 0. */
	count?: (machine: MachineDetail) => number | undefined;
	/** The tab exists only while this feature is on. */
	feature?: FeatureId;
};

export type DialogKind = "rename" | "clone" | "image" | "delete" | "export";

const DetailActions = createContext<{ openDialog: (kind: DialogKind) => void }>(
	{
		openDialog: () => {},
	},
);

/** The page-level dialogs (rename, clone, delete), for the header menu and the tabs. */
export const useDetailActions = () => useContext(DetailActions);

/** Old tab names of the click dummy, kept so existing links still open the right tab. */
const TAB_ALIAS: Record<string, DetailTabId> = {
	settings: "hardware",
	network: "hardware",
	disks: "hardware",
	vitals: "overview",
};

/** The tab of a URL segment: an alias, a known tab of this page, or Overview. */
export function resolveTab(
	segment: string | undefined,
	tabs: DetailTab[],
): DetailTabId {
	const id = segment ? (TAB_ALIAS[segment] ?? segment) : "overview";
	return tabs.some((t) => t.id === id) ? (id as DetailTabId) : "overview";
}

type PageProps = {
	name: string;
	tab: DetailTabId;
	tabs: DetailTab[];
};

export function MachineDetailPage(props: PageProps) {
	// the dialogs of a move are kept here: the machine is missing for a moment while it switches boxes
	const moves = useMoves();
	const settle = useSettleMove();
	return (
		<>
			<DetailView {...props} moves={moves} settle={settle} />
			{moves.dialog}
			{settle.dialog}
		</>
	);
}

function DetailView({
	name,
	tab,
	tabs: allTabs,
	moves,
	settle,
}: PageProps & {
	moves: Moves;
	settle: ReturnType<typeof useSettleMove>;
}) {
	const queryClient = useQueryClient();
	const detail = useMachineDetail(name);
	const features = useFeatureIds();
	// the live list: it keeps the detail current, and says whether any machine has a colour
	const { machines } = useMachines();
	const replace = useReplace();
	const wide = useWideLayout();
	const [dialog, setDialog] = useState<DialogKind | null>(null);

	// a read that fails again later leaves the page, and what is typed on it
	if (
		detail.isError &&
		(!detail.data || neoCode(detail.error) === "NOT_FOUND")
	) {
		if (neoCode(detail.error) === "NOT_FOUND") {
			return (
				<>
					<MoveNotices moves={moves} settle={settle} machine={{ name }} />
					<Card>
						<Empty
							icon="monitor"
							title={`No machine called “${name}”`}
							text="It may have been deleted, or the link is old."
							actions={
								<Button variant="primary" icon="arrow-left" asChild>
									<NavLink href="/machines">All machines</NavLink>
								</Button>
							}
						/>
					</Card>
				</>
			);
		}
		return (
			<Banner
				kind="error"
				title="Could not load the machine"
				action={<RetryButton onClick={() => void detail.refetch()} />}
			>
				{detail.error instanceof Error
					? detail.error.message
					: "Try again in a moment."}
			</Banner>
		);
	}
	if (!detail.data) {
		// The list row (cached by the list and `machines.watch`) names the machine and its state while the rest loads.
		const seed = queryClient
			.getQueryData<Machine[]>(machinesKey)
			?.find((row) => row.name === name);
		return (
			<>
				{seed ? (
					<PageHeader
						title={seed.name}
						back={{ label: "Machines", href: "/machines" }}
						status={
							<Badge kind={stateKind(seed.state)} dot>
								{stateLabel(seed.state)}
							</Badge>
						}
					/>
				) : null}
				<Card>
					<Skeleton lines={4} />
				</Card>
			</>
		);
	}

	const m = detail.data;
	const tabs = allTabs.filter(
		(t) => !t.feature || features.data?.includes(t.feature),
	);
	const current = tabs.find((t) => t.id === tab) ?? tabs[0];
	if (!current) return null;
	const base = `/machines/${encodeURIComponent(m.name)}`;

	return (
		<DetailActions.Provider value={{ openDialog: setDialog }}>
			<DetailHeader
				m={m}
				tabs={tabs}
				activeTab={current.id}
				features={features.data ?? []}
				moreActions={moves.menuFor(m)}
				colour={machineColours(moves.boxes, machines)(m)}
				boxes={moves.boxes}
			/>
			<MoveNotices moves={moves} settle={settle} machine={m} />
			<FirstStartNotice m={m} />
			<Tabs
				label="Machine sections"
				className={clsx("mch-tabs tabs-flush", !wide && "is-pills")}
				value={current.id}
				items={tabs.map((t) => ({
					id: t.id,
					label: t.label,
					href: t.id === "overview" ? base : `${base}/${t.id}`,
					dot: t.attention?.(m),
					count: t.count?.(m) || undefined,
				}))}
			/>
			<div className="mch-tabbody" data-tab={current.id}>
				{current.render(m)}
			</div>
			{dialog === "rename" ? (
				<RenameDialog machine={m} onClose={() => setDialog(null)} />
			) : null}
			{dialog === "clone" ? (
				<CloneDialog machine={m} onClose={() => setDialog(null)} />
			) : null}
			{dialog === "image" ? (
				<MakeImageDialog machine={m} onClose={() => setDialog(null)} />
			) : null}
			{dialog === "export" ? (
				<ExportDialog machine={m} onClose={() => setDialog(null)} />
			) : null}
			{dialog === "delete" ? (
				<DeleteDialog
					machine={m}
					originalOn={
						moves.boxes.byId.get(
							moves.originals?.find(
								(o) =>
									o.uuid === m.id && o.toBox === m.box && o.state === "kept",
							)?.fromBox ?? "",
						)?.name
					}
					onClose={() => setDialog(null)}
					onDeleted={() => replace("/machines", DONE)}
				/>
			) : null}
		</DetailActions.Provider>
	);
}
