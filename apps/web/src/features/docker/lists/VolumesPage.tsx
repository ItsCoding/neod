import type { DockerVolume } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NotBackedUp } from "@/components/NotBackedUp";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { Table, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useBackUpNow } from "@/features/docker/back-up-now";
import {
	awayReason,
	BoxConfirmDialog,
	boxName,
	boxOf,
	DockerBoxFilter,
	DockerBoxNotes,
	held,
	isApp,
	onBox,
	onItsBox,
	useBoxFilter,
} from "@/features/docker/boxes";
import {
	DeleteCopyDialog,
	type OldCopy,
	useCopyDeletion,
} from "@/features/docker/data/DeleteCopyDialog";
import { dataText, useDataCopies } from "@/features/docker/data/queries";
import { formatVolumeSize, formatWhen } from "@/features/docker/format";
import { CreateVolumeDialog } from "@/features/docker/lists/CreateVolumeDialog";
import { UsedBy } from "@/features/docker/lists/StackChip";
import { Stat } from "@/features/docker/lists/Stat";
import { VolumeBrowserDialog } from "@/features/docker/lists/VolumeBrowserDialog";
import {
	refreshVolumes,
	useContainers,
	useDockerFeatures,
	useVolumes,
	volumesKey,
} from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { MachineBoxChip } from "@/features/machines/MachineBox";
import {
	type MachineBoxes,
	useMachineBoxes,
} from "@/features/machines/useMachineBoxes";
import { useWideLayout } from "@/features/native/app-host";
import { useHostInfo } from "@/lib/host";
import { useOptimisticMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";

type Filter = "all" | "unused" | "nobackup";

/** Two boxes may each have a volume of one name. */
const keyOf = (v: DockerVolume) => `${boxOf(v)}/${v.name}`;
/** Whether the volume is on another box: nothing that only this server can do is offered for it. */
const elsewhere = (v: DockerVolume) => boxOf(v) !== "local";

const plural = (n: number) => `${n} volume${n === 1 ? "" : "s"}`;

/**
 * What "Prune unused" deletes: volumes nothing uses that do not belong to a stack. A stopped stack runs `compose down`, which keeps
 * its volumes but leaves them without a container, so they look unused: they hold the stack's data and are never pruned in bulk.
 */
const prunableVolumes = (all: DockerVolume[]) =>
	all.filter((v) => !v.inUse && v.stack === null && !v.data);

function BackupCell({
	v,
	timeZone,
	running,
	boxes,
}: {
	v: DockerVolume;
	boxes: MachineBoxes;
	timeZone?: string;
	running?: boolean;
}) {
	// nothing on another box is backed up
	if (elsewhere(v))
		return (
			<NotBackedUp
				box={boxName(v, boxes)}
				thisName={boxes.byId.get("local")?.name ?? "this server"}
			/>
		);
	if (running)
		return (
			<Badge kind="info" dot>
				Backing up…
			</Badge>
		);
	if (v.backup?.lastAt) {
		return (
			<div className="dkr-ld">
				<b>{formatWhen(v.backup.lastAt, Date.now(), timeZone)}</b>
				<span>
					{v.backup.lastResult === "failed"
						? "failed"
						: v.backup.enabled
							? "nightly"
							: "manual"}
				</span>
			</div>
		);
	}
	if (v.backup?.enabled)
		return <span className="dim">Scheduled, not run yet</span>;
	return v.stack ? (
		<Badge kind="warn">Not backed up</Badge>
	) : (
		<span className="dim">—</span>
	);
}

export function VolumesPage() {
	const volumes = useVolumes();
	const boxes = useMachineBoxes();
	const {
		filter: boxFilter,
		setFilter: setBoxFilter,
		inFilter,
	} = useBoxFilter(boxes);
	// which compose projects of another box are apps, which only its containers tell
	const containers = useContainers({ wanted: boxes.multi }).data ?? [];
	const features = useDockerFeatures();
	const wide = useWideLayout();
	const toast = useToast();
	const queryClient = useQueryClient();
	const timeZone = useHostInfo().data?.timeZone;
	const backup = useBackUpNow();
	const [filter, setFilter] = useState<Filter>("all");
	const [query, setQuery] = useState("");
	const [creating, setCreating] = useState(false);
	const [browsing, setBrowsing] = useState<string | null>(null);
	const [deleting, setDeleting] = useState<DockerVolume | null>(null);
	const [oldCopy, setOldCopy] = useState<OldCopy | null>(null);
	const [copyJob, setCopyJob] = useState<string | null>(null);
	useCopyDeletion(copyJob, () => setCopyJob(null));
	const copies = useDataCopies().data ?? [];
	/** The volumes the prune dialog was opened with: it deletes these or fewer, never another. */
	const [pruning, setPruning] = useState<DockerVolume[] | null>(null);
	/** What an earlier try of that dialog left out: a second try no longer looks at it. */
	const [leftBefore, setLeftBefore] = useState<string[]>([]);

	const all = volumes.data ?? [];
	/** Kept data Docker has no volume for any more (somebody removed it there): its folder is still on the disk. */
	const lost = copies.filter(
		(c) => !c.stackThere && !all.some((v) => v.data?.copy === c.id),
	);
	const copyOf = (v: DockerVolume): OldCopy | null => {
		const { data } = v;
		if (!data?.copy) return null;
		const listed = copies.find((c) => c.id === data.copy);
		return {
			id: data.copy,
			stack: data.stack,
			name: data.name,
			placeName: data.placeName,
			bytes: listed?.bytes ?? null,
			gone: listed?.gone ?? false,
			last: listed?.last ?? false,
			held: listed?.held ?? null,
			ran: listed?.ran ?? null,
			why: data.state === "used" ? "moved" : data.state,
		};
	};
	const q = query.trim().toLowerCase();
	const rows = all.filter(
		(v) =>
			inFilter(v) &&
			(!q || `${v.name} ${v.stack ?? ""}`.toLowerCase().includes(q)) &&
			(filter === "all" ||
				(filter === "unused" && !v.inUse) ||
				(filter === "nobackup" && v.stack !== null && !v.backup?.enabled)),
	);
	const away = (v: DockerVolume) => awayReason(v, boxes);
	/** A volume's name, with its box when it is not on this server. */
	const named = (v: DockerVolume) => onBox(v.name, v, boxes);
	const boxChip = (v: DockerVolume) => (
		<MachineBoxChip machine={{ box: boxOf(v) }} boxes={boxes} />
	);
	/** A size Docker, or a second box, has not told (yet): it is never counted as nothing. */
	const sizeUnknown = (v: DockerVolume) => v.sizeBytes === null;
	const sumOf = (list: DockerVolume[]) =>
		list.reduce((n, v) => n + (v.sizeBytes ?? 0), 0);
	/** What a confirmation says the data of these volumes weighs: no figure when one of them has none. */
	const weightOf = (list: DockerVolume[]) => {
		if (!list.some(sizeUnknown)) return formatVolumeSize(sumOf(list));
		return list.every(sizeUnknown)
			? "size not known"
			: "some sizes are not known";
	};
	const dataOf = (v: DockerVolume) =>
		sizeUnknown(v)
			? "Its data (size not known)"
			: `Its ${formatVolumeSize(v.sizeBytes)} of data`;

	/** Deleting leaves the list at once (design rule 5); a refusal puts the row back with the server's reason. */
	const removeVolume = useOptimisticMutation<unknown, DockerVolume>({
		mutationFn: (v) =>
			trpcClient.docker.volumes.remove.mutate({
				name: v.name,
				confirm: v.name,
				...onItsBox(v),
			}),
		updates: [
			{
				queryKey: volumesKey,
				updater: (list: DockerVolume[], v) =>
					list.filter((x) => keyOf(x) !== keyOf(v)),
			},
		],
		errorTitle: (v) => `Could not delete ${named(v)}`,
		// The confirm dialog waits for the answer and shows a refusal inline.
		toastOnError: false,
		onSuccess: (_data, v) => {
			refreshVolumes(queryClient);
			toast(`${named(v)} deleted`, { kind: "success" });
		},
	});
	/**
	 * Deletes the volumes together and waits for every answer, so the dialog stays open with its progress. The rows leave the list as
	 * the deletions succeed (not before), so a failure only ever leaves the volumes that were not deleted, and the dialog says how
	 * many went.
	 */
	const prune = async (list: DockerVolume[], left: string[]) => {
		const stayed = left.length ? `Not deleted: ${left.join(", ")}.` : "";
		const results = await Promise.allSettled(
			list.map((v) =>
				trpcClient.docker.volumes.remove.mutate({
					name: v.name,
					confirm: v.name,
					...onItsBox(v),
				}),
			),
		);
		const gone = list.filter((_, i) => results[i]?.status === "fulfilled");
		const failed = results.flatMap((r, i) => {
			const v = list[i];
			return r.status === "rejected" && v ? [{ v, reason: r.reason }] : [];
		});
		if (gone.length)
			queryClient.setQueriesData<DockerVolume[]>(
				{ queryKey: volumesKey },
				(cached) =>
					cached?.filter((v) => !gone.some((g) => keyOf(g) === keyOf(v))),
			);
		refreshVolumes(queryClient);
		if (failed.length) {
			// the dialog stays for another try, with what is left to delete
			setPruning(failed.map((f) => f.v));
			setLeftBefore(left);
			const refused = failed
				.map(
					(f) => `${named(f.v)} (${messageOf(f.reason, "The host refused.")})`,
				)
				.join(", ");
			throw new Error(
				`${gone.length} of ${list.length} deleted. Could not delete ${refused}.${stayed && ` ${stayed}`}`,
			);
		}
		const [only] = list;
		toast(
			list.length === 1 && only
				? `${named(only)} deleted`
				: `${list.length} unused volumes deleted`,
			{ kind: "success", ...(stayed ? { sub: stayed } : {}) },
		);
	};
	const menu = (v: DockerVolume): MenuItem[] => [
		elsewhere(v)
			? {
					label: `Browse files (not on ${boxName(v, boxes)} yet)`,
					icon: "folder",
					disabled: true,
				}
			: {
					label: "Browse files…",
					icon: "folder",
					onSelect: () => setBrowsing(v.name),
				},
		// a backup is of this server's app of that name, never of another box's
		...(features.backups && v.stack && !elsewhere(v)
			? [
					{
						label: backup.isRunning(v.stack) ? "Backing up…" : "Back up now",
						icon: "archive" as const,
						disabled: backup.isRunning(v.stack),
						onSelect: () => void backup.start(v.stack as string),
					},
					{ divider: true as const },
				]
			: []),
		v.data?.copy
			? {
					label: "Delete the old copy…",
					icon: "trash",
					danger: true,
					onSelect: () => setOldCopy(copyOf(v)),
				}
			: {
					label:
						v.inUse || v.data
							? `In use by ${v.data?.stack ?? v.stack ?? "a container"}`
							: "Delete volume…",
					icon: "trash",
					danger: !v.inUse && !v.data,
					disabled: v.inUse || v.data !== undefined,
					onSelect: () => setDeleting(v),
				},
	];

	/** The row's menu; for a box that is away a button that says why there is none. */
	const actions = (v: DockerVolume) => {
		const reason = away(v);
		const label = `Actions for ${named(v)}`;
		return reason ? (
			<Button
				variant="ghost"
				size="sm"
				iconOnly
				className="kebab"
				icon="more-vertical"
				aria-label={label}
				disabledReason={reason}
			/>
		) : (
			<Kebab items={menu(v)} label={label} />
		);
	};

	const usedBy = (v: DockerVolume) =>
		v.stack && !isApp(v, containers) ? (
			<span className="dim">{v.stack}</span>
		) : (
			<UsedBy stacks={v.stack ? [v.stack] : []} />
		);

	if (volumes.isError && all.length === 0) {
		return (
			<Banner
				kind="error"
				title="Could not load the volumes"
				action={<RetryButton onClick={() => void volumes.refetch()} />}
			>
				{messageOf(volumes.error, "The host did not answer.")}
			</Banner>
		);
	}
	if (!volumes.data) {
		return <Skeleton kind="rows" lines={5} />;
	}
	const empty = (
		<Empty
			icon="database"
			title="No volumes match"
			text="Create a volume or clear the filter."
		/>
	);

	const unused = all.filter((v) => !v.inUse);
	const prunable = prunableVolumes(all).filter((v) => inFilter(v) && !away(v));
	const listed = new Map(all.map((v) => [keyOf(v), v]));
	const stillListed = (v: DockerVolume) => listed.get(keyOf(v));
	/** How a volume is no longer the one a dialog showed. */
	const changed = (v: DockerVolume) => {
		const now = stillListed(v);
		if (!now) return "gone";
		if (now.createdAt !== v.createdAt) return "another one now";
		return now.inUse || now.stack !== v.stack ? "in use" : undefined;
	};
	const toDelete =
		deleting && held([deleting], stillListed, boxes, named, changed);
	const lookedAt = pruning && held(pruning, stillListed, boxes, named, changed);
	const toPrune = lookedAt && {
		...lookedAt,
		left: [...new Set([...leftBefore, ...lookedAt.left])],
	};
	const pruneMessage = ({ list, left, label }: NonNullable<typeof toPrune>) => {
		// an entry of another box stays in the list when it changed: it is not among what the sentence calls unused
		const still = list.filter((v) => !changed(v));
		const marked = list.filter((v) => changed(v)).map(label);
		const one = still.length === 1;
		return [
			still.length
				? `${still.map(label).join(", ")} ${one ? "is" : "are"} not used by any container and ${one ? "does" : "do"} not belong to a stack. Volumes of stacks are never deleted here, even when the stack is stopped. ${one ? "This volume and its data" : "These volumes and their data"} (${weightOf(still)}) will be deleted for good.`
				: "",
			left.length ? `Not deleted: ${left.join(", ")}.` : "",
			marked.length ? `Changed: ${marked.join(", ")}.` : "",
		]
			.filter(Boolean)
			.join(" ");
	};
	const backedUp = all.filter((v) => v.backup?.enabled);
	const total = sumOf(all);
	// with a second box: one that is away, or has not told any of its sizes, is named as left out of the sum
	const uncounted = boxes.multi
		? [...new Set(all.map(boxOf))].flatMap((box) => {
				const there = all.filter((v) => boxOf(v) === box);
				const [first] = there;
				const out =
					there.some((v) => away(v)) || there.every((v) => sizeUnknown(v));
				return out && first ? [boxName(first, boxes)] : [];
			})
		: [];
	const where = !boxes.multi
		? " on this host"
		: uncounted.length
			? `, ${uncounted.join(", ")} not counted`
			: boxes.boxes.length === 2
				? " on both boxes"
				: " on all boxes";
	const partly = all.some(
		(v) => sizeUnknown(v) && !uncounted.includes(boxName(v, boxes)),
	);
	const sizeSub =
		all.length > 0 && all.every(sizeUnknown)
			? "sizes not known"
			: `${formatVolumeSize(total)}${where}${partly ? ", some sizes not known" : ""}`;
	// volumes are made on this server; with the filter on another box the new one would not show
	const noCreate =
		boxFilter === "all" || boxFilter === "local"
			? undefined
			: `Creating volumes on ${boxName({ box: boxFilter }, boxes)} comes in a later version.`;

	return (
		<>
			<div className="dkr-stats">
				<Stat k="Volumes" v={all.length} sub={sizeSub} />
				{features.backups ? (
					<Stat
						k="Backed up"
						v={backedUp.length}
						sub={`of ${all.filter((v) => v.stack !== null).length} stack volumes`}
					/>
				) : null}
				<Stat
					k="Unused"
					v={unused.length}
					sub={
						unused.length ? unused.slice(0, 2).map(named).join(", ") : "none"
					}
					tone={unused.length ? "warn" : undefined}
				/>
			</div>
			<div className="dkr-tools mt16">
				<div className="dkr-search">
					<Input
						type="search"
						icon="search"
						value={query}
						placeholder="Search volumes or stacks…"
						aria-label="Search volumes"
						onChange={(e) => setQuery(e.target.value)}
					/>
				</div>
				<Segmented
					label="Filter volumes"
					value={filter}
					onValueChange={(v) => setFilter(v as Filter)}
					options={[
						{ value: "all", label: "All" },
						{
							value: "unused",
							label: "Unused",
							count: all.filter((v) => !v.inUse).length,
						},
						...(features.backups
							? [{ value: "nobackup", label: "No backup" }]
							: []),
					]}
				/>
				<span className="dkr-tool-r">
					<Button
						size="sm"
						icon="trash"
						disabled={prunable.length === 0}
						disabledReason={
							prunable.length === 0
								? "Nothing to prune: every volume is in use or belongs to a stack."
								: undefined
						}
						onClick={() => {
							setLeftBefore([]);
							setPruning(prunable);
						}}
					>
						Prune unused
					</Button>
					<Button
						size="sm"
						variant="primary"
						icon="plus"
						disabledReason={noCreate}
						onClick={() => setCreating(true)}
					>
						New volume
					</Button>
				</span>
			</div>
			<DockerBoxFilter
				boxes={boxes}
				entries={all}
				value={boxFilter}
				onChange={setBoxFilter}
			/>
			<DockerBoxNotes
				boxes={boxes}
				entries={all}
				list="volumes"
				filter={boxFilter}
			/>
			<div className={boxes.multi ? "mt12 bx-tbl" : "mt12"}>
				{wide ? (
					<Table
						rows={rows}
						rowKey={keyOf}
						rowAttrs={(v) => ({ "data-off": away(v) ? "" : undefined })}
						empty={empty}
						columns={[
							{
								key: "name",
								label: "Volume",
								render: (v) => (
									<div className="cell-name">
										<Tile icon="database" />
										<div className="name-2">
											{boxes.multi ? (
												<div className="bx-nl">
													<b className="mono">{v.name}</b>
													{boxChip(v)}
												</div>
											) : (
												<b className="mono">{v.name}</b>
											)}
											<span className={v.data ? undefined : "mono"}>
												{v.nfs
													? `nfs · ${v.nfs.mount}/${v.nfs.subdir}`
													: (dataText(v) ?? v.mountpoint)}
											</span>
										</div>
									</div>
								),
							},
							{
								key: "driver",
								label: "Driver",
								width: "84px",
								render: (v) => (
									<Badge kind="outline" sq>
										{v.nfs ? "nfs" : v.driver}
									</Badge>
								),
							},
							{
								key: "size",
								label: "Size",
								width: "86px",
								render: (v) => (
									<span className="mono">{formatVolumeSize(v.sizeBytes)}</span>
								),
							},
							{
								key: "used",
								label: "Used by",
								render: usedBy,
							},
							...(features.backups
								? [
										{
											key: "backup",
											label: "Last backup",
											width: "150px",
											render: (v: DockerVolume) => (
												<BackupCell
													boxes={boxes}
													v={v}
													timeZone={timeZone}
													running={Boolean(
														v.stack && backup.isRunning(v.stack),
													)}
												/>
											),
										},
									]
								: []),
							{
								key: "actions",
								srLabel: "Actions",
								width: "60px",
								align: "r" as const,
								render: actions,
							},
						]}
					/>
				) : (
					<div className="card tbl-card">
						<div className="list">
							{rows.length === 0
								? empty
								: rows.map((v) => (
										<div
											className={`lrow${away(v) ? " is-off" : ""}`}
											key={keyOf(v)}
										>
											<Tile icon="database" />
											<div className="name-2">
												<b className="mono" style={{ fontSize: 13 }}>
													{v.name}
												</b>
												<span>
													{formatVolumeSize(v.sizeBytes)} ·{" "}
													{dataText(v) ?? v.stack ?? "unused"}
													{features.backups
														? v.backup?.lastAt
															? ` · backed up ${formatWhen(v.backup.lastAt, Date.now(), timeZone)}`
															: v.backup?.enabled
																? " · backup scheduled"
																: " · no backup"
														: ""}
												</span>
												{boxChip(v)}
											</div>
											{actions(v)}
										</div>
									))}
						</div>
					</div>
				)}
			</div>
			{lost.length > 0 ? (
				<Card className="mt12">
					<div className="list">
						{lost.map((c) => (
							<div className="lrow" key={c.id}>
								<Tile icon="archive" />
								<div className="name-2">
									<b>
										Kept from the deleted app {c.stack}: {c.name}
									</b>
									<span>
										{[
											c.placeName,
											c.bytes === null ? null : formatVolumeSize(c.bytes),
											formatWhen(c.at, Date.now(), timeZone),
										]
											.filter(Boolean)
											.join(" · ")}
									</span>
								</div>
								<Button
									size="sm"
									variant={c.gone ? "secondary" : "danger"}
									disabledReason={
										copyJob ? "Another copy is being deleted" : undefined
									}
									onClick={() => setOldCopy(c)}
								>
									{c.gone ? "Take off the list" : "Delete the old copy"}
								</Button>
							</div>
						))}
					</div>
				</Card>
			) : null}
			{oldCopy ? (
				<DeleteCopyDialog
					copy={oldCopy}
					onClose={() => setOldCopy(null)}
					onStarted={setCopyJob}
				/>
			) : null}
			{browsing ? (
				<VolumeBrowserDialog
					volume={browsing}
					onClose={() => setBrowsing(null)}
				/>
			) : null}
			{creating ? (
				<CreateVolumeDialog
					// a name taken on another box is free here
					existing={all.filter((v) => !elsewhere(v)).map((v) => v.name)}
					onClose={() => setCreating(false)}
				/>
			) : null}
			{deleting ? (
				<BoxConfirmDialog
					open
					onOpenChange={(open) => !open && setDeleting(null)}
					why={toDelete?.why}
					title={`Delete ${named(deleting)}?`}
					confirmLabel="Delete volume"
					confirmText={deleting.name}
					danger
					message={
						deleting.stack
							? `This volume belongs to the stack ${deleting.stack}, which has no running containers. ${dataOf(deleting)} will be deleted for good, and the stack will start with an empty volume.`
							: `Nothing uses this volume. ${dataOf(deleting)} will be deleted for good.`
					}
					onConfirm={() => removeVolume.mutateAsync(deleting)}
				/>
			) : null}
			{toPrune && pruning ? (
				<BoxConfirmDialog
					open
					onOpenChange={(open) => !open && setPruning(null)}
					why={toPrune.why}
					title="Delete unused volumes?"
					still
					// never "0 volumes": when none is left, the dialog keeps its number and is off
					confirmLabel={`Delete ${plural(toPrune.list.length || pruning.length)}`}
					confirmText="prune"
					danger
					message={pruneMessage(toPrune)}
					onConfirm={() => prune(toPrune.list, toPrune.left)}
				/>
			) : null}
		</>
	);
}
