import type { DockerVolume } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { Table, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useBackUpNow } from "@/features/docker/back-up-now";
import { formatVolumeSize, formatWhen } from "@/features/docker/format";
import { CreateVolumeDialog } from "@/features/docker/lists/CreateVolumeDialog";
import { UsedBy } from "@/features/docker/lists/StackChip";
import { Stat } from "@/features/docker/lists/Stat";
import { VolumeBrowserDialog } from "@/features/docker/lists/VolumeBrowserDialog";
import {
	useDockerFeatures,
	useVolumes,
	volumesKey,
} from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { useWideLayout } from "@/features/native/app-host";
import { useHostInfo } from "@/lib/host";
import { useOptimisticMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";

type Filter = "all" | "unused" | "nobackup";

const stacksOf = (v: DockerVolume) => (v.stack ? [v.stack] : []);

/**
 * What "Prune unused" deletes: volumes nothing uses that do not belong to a stack. A stopped stack runs `compose down`, which keeps
 * its volumes but leaves them without a container, so they look unused: they hold the stack's data and are never pruned in bulk.
 */
const prunableVolumes = (all: DockerVolume[]) =>
	all.filter((v) => !v.inUse && v.stack === null);

function BackupCell({
	v,
	timeZone,
	running,
}: {
	v: DockerVolume;
	timeZone?: string;
	running?: boolean;
}) {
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
	const [pruning, setPruning] = useState(false);

	const all = volumes.data ?? [];
	const rows = useMemo(() => {
		const q = query.trim().toLowerCase();
		return all.filter(
			(v) =>
				(!q || `${v.name} ${v.stack ?? ""}`.toLowerCase().includes(q)) &&
				(filter === "all" ||
					(filter === "unused" && !v.inUse) ||
					(filter === "nobackup" && v.stack !== null && !v.backup?.enabled)),
		);
	}, [all, query, filter]);

	/** Deleting leaves the list at once (design rule 5); a refusal puts the row back with the server's reason. */
	const removeVolume = useOptimisticMutation<unknown, string>({
		mutationFn: (name) =>
			trpcClient.docker.volumes.remove.mutate({ name, confirm: name }),
		updates: [
			{
				queryKey: volumesKey,
				updater: (list: DockerVolume[], name) =>
					list.filter((v) => v.name !== name),
			},
		],
		errorTitle: (name) => `Could not delete ${name}`,
		// The confirm dialog waits for the answer and shows a refusal inline.
		toastOnError: false,
		onSuccess: (_data, name) => toast(`${name} deleted`, { kind: "success" }),
	});
	/**
	 * Deletes the volumes together and waits for every answer, so the dialog stays open with its progress. The rows leave the list as
	 * the deletions succeed (not before), so a failure only ever leaves the volumes that were not deleted, and the dialog says how
	 * many went.
	 */
	const prune = async (names: string[]) => {
		const results = await Promise.allSettled(
			names.map((name) =>
				trpcClient.docker.volumes.remove.mutate({ name, confirm: name }),
			),
		);
		const gone = names.filter((_, i) => results[i]?.status === "fulfilled");
		const failed = results.flatMap((r, i) =>
			r.status === "rejected" ? [{ name: names[i], reason: r.reason }] : [],
		);
		if (gone.length)
			queryClient.setQueryData<DockerVolume[]>(volumesKey, (list) =>
				list?.filter((v) => !gone.includes(v.name)),
			);
		void queryClient.invalidateQueries({ queryKey: volumesKey });
		if (failed.length)
			throw new Error(
				`${gone.length} of ${names.length} deleted. Could not delete ${failed.map((f) => `${f.name} (${messageOf(f.reason, "The host refused.")})`).join(", ")}.`,
			);
		toast(
			names.length === 1
				? `${names[0]} deleted`
				: `${names.length} unused volumes deleted`,
			{ kind: "success" },
		);
	};
	const menu = (v: DockerVolume): MenuItem[] => [
		{
			label: "Browse files…",
			icon: "folder",
			onSelect: () => setBrowsing(v.name),
		},
		...(features.backups && v.stack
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
		{
			label: v.inUse
				? `In use by ${v.stack ?? "a container"}`
				: "Delete volume…",
			icon: "trash",
			danger: !v.inUse,
			disabled: v.inUse,
			onSelect: () => setDeleting(v),
		},
	];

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
	const prunable = prunableVolumes(all);
	const backedUp = all.filter((v) => v.backup?.enabled);
	const total = all.reduce((n, v) => n + (v.sizeBytes ?? 0), 0);

	return (
		<>
			<div className="dkr-stats">
				<Stat
					k="Volumes"
					v={all.length}
					sub={`${formatVolumeSize(total)} on this host`}
				/>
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
						unused.length
							? unused
									.slice(0, 2)
									.map((v) => v.name)
									.join(", ")
							: "none"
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
						onClick={() => setPruning(true)}
					>
						Prune unused
					</Button>
					<Button
						size="sm"
						variant="primary"
						icon="plus"
						onClick={() => setCreating(true)}
					>
						New volume
					</Button>
				</span>
			</div>
			<div className="mt12">
				{wide ? (
					<Table
						rows={rows}
						rowKey={(v) => v.name}
						empty={empty}
						columns={[
							{
								key: "name",
								label: "Volume",
								render: (v) => (
									<div className="cell-name">
										<Tile icon="database" />
										<div className="name-2">
											<b className="mono">{v.name}</b>
											<span className="mono">
												{v.nfs
													? `nfs · ${v.nfs.mount}/${v.nfs.subdir}`
													: v.mountpoint}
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
								render: (v) => <UsedBy stacks={stacksOf(v)} />,
							},
							...(features.backups
								? [
										{
											key: "backup",
											label: "Last backup",
											width: "150px",
											render: (v: DockerVolume) => (
												<BackupCell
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
								render: (v) => (
									<Kebab items={menu(v)} label={`Actions for ${v.name}`} />
								),
							},
						]}
					/>
				) : (
					<div className="card tbl-card">
						<div className="list">
							{rows.length === 0
								? empty
								: rows.map((v) => (
										<div className="lrow" key={v.name}>
											<Tile icon="database" />
											<div className="name-2">
												<b className="mono" style={{ fontSize: 13 }}>
													{v.name}
												</b>
												<span>
													{formatVolumeSize(v.sizeBytes)} ·{" "}
													{v.stack ?? "unused"}
													{features.backups
														? v.backup?.lastAt
															? ` · backed up ${formatWhen(v.backup.lastAt, Date.now(), timeZone)}`
															: v.backup?.enabled
																? " · backup scheduled"
																: " · no backup"
														: ""}
												</span>
											</div>
											<Kebab items={menu(v)} label={`Actions for ${v.name}`} />
										</div>
									))}
						</div>
					</div>
				)}
			</div>
			{browsing ? (
				<VolumeBrowserDialog
					volume={browsing}
					onClose={() => setBrowsing(null)}
				/>
			) : null}
			{creating ? (
				<CreateVolumeDialog
					existing={all.map((v) => v.name)}
					onClose={() => setCreating(false)}
				/>
			) : null}
			{deleting ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setDeleting(null)}
					title={`Delete ${deleting.name}?`}
					confirmLabel="Delete volume"
					confirmText={deleting.name}
					danger
					message={
						deleting.stack
							? `This volume belongs to the stack ${deleting.stack}, which has no running containers. Its ${formatVolumeSize(deleting.sizeBytes)} of data will be deleted for good, and the stack will start with an empty volume.`
							: `Nothing uses this volume. Its ${formatVolumeSize(deleting.sizeBytes)} of data will be deleted for good.`
					}
					onConfirm={() => removeVolume.mutateAsync(deleting.name)}
				/>
			) : null}
			{pruning ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setPruning(false)}
					title="Delete unused volumes?"
					confirmLabel={`Delete ${prunable.length} volume${prunable.length === 1 ? "" : "s"}`}
					confirmText="prune"
					danger
					message={`${prunable.map((v) => v.name).join(", ")} ${prunable.length === 1 ? "is" : "are"} not used by any container and ${prunable.length === 1 ? "does" : "do"} not belong to a stack. Volumes of stacks are never deleted here, even when the stack is stopped. ${prunable.length === 1 ? "This volume and its data" : "These volumes and their data"} (${formatVolumeSize(prunable.reduce((n, v) => n + (v.sizeBytes ?? 0), 0))}) will be deleted for good.`}
					onConfirm={() => prune(prunable.map((v) => v.name))}
				/>
			) : null}
		</>
	);
}
