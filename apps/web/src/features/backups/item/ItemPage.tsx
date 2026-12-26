import type { BackupItemView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { DONE, useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import type { MenuItem } from "@/components/ui/menu";
import { Tabs } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { HeroCard } from "@/features/native/HeroCard";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { ICloudNotices } from "../icloud/AccountTab";
import { ICloudRunPanel } from "../icloud/RunPanel";
import { refreshBackups, useItem, usePoints } from "../queries";
import { useRestoreGoneReason } from "../servers/queries";
import {
	BackupsFrame,
	blockerFor,
	runBlock,
	useGate,
} from "../shell/BackupsFrame";
import { useItemDialogs } from "../shell/dialogs";
import { formatBytes, timeAgo, useZone, whenWords } from "../shell/format";
import { RunningLine } from "../shell/job-progress";
import {
	KIND_LABEL,
	SPACE_HINT,
	scheduleLine,
	spaceWords,
} from "../shell/model";
import { itemHref, useReplace } from "../shell/nav";
import { KindTile, LoadError, StateBadge } from "../shell/parts";
import { BackupsTab } from "./BackupsTab";
import {
	BrowseTab,
	available as browseAvailable,
	canBrowse,
} from "./BrowseTab";
import { IncludedTab } from "./IncludedTab";
import { OldDisks } from "./OldDisks";
import { ScheduleTab } from "./ScheduleTab";
import { useVerify } from "./useVerify";

export type ItemTabId = "backups" | "browse" | "included" | "schedule";

/**
 * What an incomplete item lacks. A part of another server may be gone (no backup will take it, though an older copy may be kept)
 * or only wait for the next backup; for the other kinds it is missing from the last one.
 */
function incompleteWords(item: BackupItemView): string {
	const parts = item.missing?.join(", ") || "a part you switched on";
	if (
		item.kind !== "server-project" &&
		item.kind !== "server-container" &&
		item.kind !== "server-folders" &&
		!item.missingGone?.length
	)
		return `Some parts are missing from the last backup: ${parts}`;
	const gone = item.missingGone ?? [];
	const waiting = (item.missing ?? []).filter((p) => !gone.includes(p));
	return [
		...(gone.length > 0 ? [`Cannot be copied: ${gone.join(", ")}`] : []),
		...(waiting.length > 0
			? [`Waiting for the next backup: ${waiting.join(", ")}`]
			: []),
	].join(" · ");
}

/** The tabs of an item: Browse is there for kinds whose backups can be looked into (not machines) once the part exists. */
export function tabsOf(
	item: BackupItemView,
): { id: ItemTabId; label: string }[] {
	return [
		{ id: "backups", label: "Backups" },
		...(browseAvailable && canBrowse(item.kind)
			? [{ id: "browse" as const, label: "Browse" }]
			: []),
		{ id: "included", label: "What is included" },
		{ id: "schedule", label: "Schedule" },
	];
}

/** A tab from the address; one the item does not have shows the first. */
export function resolveTab(
	segment: string | undefined,
	item: BackupItemView | undefined,
): ItemTabId {
	const tabs = item ? tabsOf(item) : [];
	return tabs.find((t) => t.id === segment)?.id ?? "backups";
}

/** Removes a "This host" folder item once its name is typed. */
function RemoveFolderItem({
	item,
	onClose,
}: {
	item: BackupItemView;
	onClose: () => void;
}) {
	const retry = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	const replace = useReplace();
	const toast = useToast();
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Remove ${item.name}?`}
			message="The item and its schedule are removed. Its backups stay in the repository until their retention removes them."
			confirmLabel="Remove item"
			confirmText={item.name}
			danger
			onConfirm={async () => {
				await retry(() =>
					trpcClient.backups.items.folders.remove.mutate({
						id: item.id,
						confirm: item.name,
					}),
				);
				await refreshBackups(queryClient);
				toast(`${item.name} was removed`, { kind: "success" });
				replace("/backups", DONE);
			}}
		/>
	);
}

/** `/backups/item/<id>[/<tab>]`: the hero of one item and its tabs. */
export function ItemPage({
	id,
	tab: segment,
	point,
}: {
	id: string;
	tab?: string | undefined;
	point?: string | undefined;
}) {
	const go = useGo();
	const zone = useZone();
	const item = useItem(id);
	const gate = useGate();
	// nothing is restored onto a server that was removed: said before the sheet opens
	const goneReason = useRestoreGoneReason(item.data ?? { group: "" });
	const points = usePoints(id, item.isSuccess);
	const verify = useVerify(id);
	const [removing, setRemoving] = useState(false);
	const dialogs = useItemDialogs(item.data ? [item.data] : []);

	// a read that fails again later leaves the page, and what is typed on it
	if (item.isError && (!item.data || neoCode(item.error) === "NOT_FOUND")) {
		if (neoCode(item.error) === "NOT_FOUND") {
			return (
				<BackupsFrame title="Backups">
					<Card>
						<Empty
							icon="archive"
							title={`No item called “${id}”`}
							text="It may be gone, or the link is old."
							actions={
								<Button
									variant="primary"
									icon="arrow-left"
									onClick={() => go("/backups")}
								>
									Overview
								</Button>
							}
						/>
					</Card>
				</BackupsFrame>
			);
		}
		return (
			<BackupsFrame title="Backups">
				<LoadError
					title="Could not load this item"
					error={item.error}
					loading={item.isFetching}
					onRetry={() => void item.refetch()}
				/>
			</BackupsFrame>
		);
	}
	if (!item.data)
		return (
			<BackupsFrame title="Backups">
				<Card>
					<Skeleton lines={4} />
				</Card>
			</BackupsFrame>
		);
	const it = item.data;
	const tab = resolveTab(segment, it);
	const tabs = tabsOf(it);
	// the iCloud archive: its own folder instead of the repository, no restore points, and a sign-in that can run out
	const cloud = it.kind === "icloud";
	const blocker = blockerFor(gate, it.kind);
	const noRepoReason =
		it.state === "signin"
			? "Sign in again first."
			: (runBlock(gate, it.kind, it.target) ?? undefined);
	const turnOn = it.state === "off" || (it.state === "never" && !it.enabled);
	const more: MenuItem[] = [
		// an item that is off has "Turn on backups" in front; backing up by hand stays possible from here
		...(turnOn
			? [
					{
						label: "Back up now",
						icon: "play" as const,
						disabled: Boolean(blocker ?? noRepoReason),
						onSelect: () => dialogs.open({ kind: "run", itemId: it.id }),
					},
				]
			: []),
		...(it.newest && !cloud
			? [
					{
						label: "Verify the newest backup",
						icon: "shield-check" as const,
						onSelect: () => void verify(),
					},
				]
			: []),
		{
			label: "Edit the schedule",
			icon: "clock",
			href: itemHref(it.id, "schedule"),
		},
		{
			label: "What is included",
			icon: "list",
			href: itemHref(it.id, "included"),
		},
		...(it.links.app
			? [
					{ divider: true as const },
					{
						label: `Open ${it.name} in ${it.kind === "machine" ? "Machines" : "Docker"}`,
						icon:
							it.kind === "machine"
								? ("monitor" as const)
								: ("layers" as const),
						href: it.links.app,
					},
				]
			: []),
		...(it.kind === "neo"
			? [
					{ divider: true as const },
					{
						label: "Show the repository password…",
						icon: "key" as const,
						href: "/backups/storage",
					},
				]
			: []),
		...(it.kind === "host-folders"
			? [
					{ divider: true as const },
					{
						label: "Remove this item…",
						icon: "trash" as const,
						danger: true,
						onSelect: () => setRemoving(true),
					},
				]
			: []),
	];
	const reasonRun = blocker ?? noRepoReason;
	const backups = points.data?.length;
	return (
		<BackupsFrame title={it.name}>
			<HeroCard
				back={{ label: "Overview", href: "/backups" }}
				tile={<KindTile kind={it.kind} lg />}
				title={it.name}
				badges={
					<>
						<StateBadge state={it.state} />
						<Badge kind="outline">{KIND_LABEL[it.kind]}</Badge>
						{cloud ? (
							<Badge kind="outline">Plain files</Badge>
						) : it.kind === "machine" && gate.folderRoute ? (
							<Badge kind="warn">Not encrypted</Badge>
						) : (
							<Badge kind="outline" icon="lock">
								Encrypted
							</Badge>
						)}
					</>
				}
				sub={`${scheduleLine(it.schedule, it.enabled, it.kind)}${it.enabled ? (it.schedule.mode === "own" ? " · own schedule" : " · default schedule") : ""}${it.state === "incomplete" ? ` · ${incompleteWords(it)}` : ""}`}
				facts={[
					...(cloud
						? []
						: [
								{
									label: "Space used",
									value: (
										<span data-testid="bk-space-used" title={SPACE_HINT}>
											{spaceWords(it.repoBytes, backups)}
										</span>
									),
								},
							]),
					{
						label: "Newest",
						value: it.newest ? timeAgo(it.newest.at) : "Never",
					},
					{
						label: "Next run",
						value: it.nextRunAt
							? whenWords(it.nextRunAt, Date.now(), zone)
							: it.state === "signin"
								? "Paused"
								: "Off",
					},
				]}
				actions={
					<>
						{turnOn ? (
							<Button
								variant="primary"
								icon="power"
								{...(noRepoReason ? { disabledReason: noRepoReason } : {})}
								onClick={() => dialogs.open({ kind: "turn-on", itemId: it.id })}
							>
								Turn on backups
							</Button>
						) : (
							<Button
								variant="primary"
								icon="play"
								disabled={it.running}
								{...(reasonRun ? { disabledReason: reasonRun } : {})}
								onClick={() => dialogs.open({ kind: "run", itemId: it.id })}
							>
								Back up now
							</Button>
						)}
						{it.newest && !cloud ? (
							<Button
								icon="undo"
								{...(gate.blocker || goneReason
									? { disabledReason: gate.blocker ?? goneReason }
									: {})}
								onClick={() => dialogs.open({ kind: "restore", itemId: it.id })}
							>
								Restore…
							</Button>
						) : null}
					</>
				}
				more={more}
				moreLabel={`More actions for ${it.name}`}
			>
				{it.running ? (
					<div className="bk-hero-run">
						<b>Backing up now</b>
						<RunningLine itemId={it.id} />
					</div>
				) : null}
			</HeroCard>
			{cloud ? (
				<>
					<ICloudNotices />
					<ICloudRunPanel />
				</>
			) : null}
			{it.kind === "machine" ? <OldDisks item={it} /> : null}
			<Tabs
				label="Item sections"
				className="tabs-flush"
				value={tab}
				items={tabs.map((t) => ({
					id: t.id,
					label: t.label,
					href: itemHref(it.id, t.id),
					...(t.id === "backups" && backups ? { count: backups } : {}),
				}))}
			/>
			<div className="bk-item" data-tab-body={tab}>
				{tab === "backups" ? (
					<BackupsTab
						item={it}
						onRestore={(pointId) =>
							dialogs.open({ kind: "restore", itemId: it.id, pointId })
						}
						onRun={() => dialogs.open({ kind: "run", itemId: it.id })}
						onTurnOn={() => dialogs.open({ kind: "turn-on", itemId: it.id })}
						onDelete={(pointId, label, note) =>
							dialogs.open({
								kind: "delete",
								itemId: it.id,
								pointId,
								label,
								note,
							})
						}
						onNote={(run, label) =>
							dialogs.open({ kind: "note", itemId: it.id, run, label })
						}
						onBrowse={(pointId) =>
							go(
								`${itemHref(it.id, "browse")}?point=${encodeURIComponent(pointId)}`,
							)
						}
					/>
				) : tab === "browse" ? (
					<BrowseTab
						item={it}
						{...(point ? { pointId: point } : {})}
						onRestore={(pointId, paths) =>
							dialogs.open({ kind: "restore", itemId: it.id, pointId, paths })
						}
					/>
				) : tab === "included" ? (
					<IncludedTab item={it} />
				) : (
					<ScheduleTab item={it} />
				)}
			</div>
			{dialogs.element}
			{removing ? (
				<RemoveFolderItem item={it} onClose={() => setRemoving(false)} />
			) : null}
		</BackupsFrame>
	);
}
