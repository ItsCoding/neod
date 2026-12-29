import type { DockerVolume, MountView, StackDetail } from "@neo/shared";
import { DATA_DISKS_ROOT, stackItemId } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { Table, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { ItemSummary } from "@/features/backups/summary/ItemSummary";
import { DataCard } from "@/features/docker/data/DataCard";
import { useStackData } from "@/features/docker/data/queries";
import {
	formatSize,
	formatVolumeSize,
	formatWhen,
	stackHref,
	terminalHref,
} from "@/features/docker/format";
import { VolumeBrowserDialog } from "@/features/docker/lists/VolumeBrowserDialog";
import {
	refreshVolumes,
	stackDetailKey,
	stackStorageKey,
	useDockerFeatures,
} from "@/features/docker/queries";
import { AddMountDialog } from "@/features/docker/stack/AddMountDialog";
import { DeployDialog } from "@/features/docker/stack/DeployDialog";
import { EditMountDialog } from "@/features/docker/stack/EditMountDialog";
import { messageOf } from "@/features/docker/useStacks";
import { useWideLayout } from "@/features/native/app-host";
import { dockerStackKey } from "@/features/settings/backups/dockerQueries";
import { copyText } from "@/lib/hooks";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";

type MountState = {
	kind: "ok" | "info" | "warn" | "bad";
	label: string;
	sub?: string;
};

/** What the Check column says about a bind or NAS mount; `diskAway`: the stack waits for its data disk. */
export function mountState(m: MountView, diskAway = false): MountState {
	if (m.nas && !m.nas.mounted)
		return {
			kind: "bad",
			label: "NAS offline",
			sub: `${m.nas.mount} is not mounted`,
		};
	if (m.exists === true)
		return { kind: "ok", label: m.nas ? "On the NAS" : "Exists" };
	if (m.exists === null)
		return {
			kind: "info",
			label: "Created on deploy",
			sub: "inside the project folder",
		};
	// its folder is on the disk: one made in the empty place would only hide that
	if (diskAway && m.source?.startsWith(`${DATA_DISKS_ROOT}/`))
		return {
			kind: "info",
			label: "Disk not connected",
			sub: "the folder is on it",
		};
	return {
		kind: "warn",
		label: "Path missing",
		sub: m.nas ? "not found on the NAS share" : "not found on this host",
	};
}

/** Two services may mount the same folder at the same path, so a row is named by all three. */
const rowKey = (m: MountView) => `${m.origin}:${m.service}:${m.target}`;

const CHECK_ICON = {
	ok: "check-circle",
	info: "info",
	warn: "alert-triangle",
	bad: "alert-triangle",
} as const;

function Section({
	title,
	count,
	sub,
	actions,
}: {
	title: string;
	count: number;
	sub?: string;
	actions?: React.ReactNode;
}) {
	return (
		<div className="dkr-sec-h">
			<h2>
				{title} <span className="count">{count}</span>
				{sub ? <small>{sub}</small> : null}
			</h2>
			{actions}
		</div>
	);
}

export function StorageTab({ stack }: { stack: StackDetail }) {
	const features = useDockerFeatures();
	const wide = useWideLayout();
	const toast = useToast();
	const queryClient = useQueryClient();
	const timeZone = useHostInfo().data?.timeZone;
	const storage = useQuery({
		queryKey: stackStorageKey(stack.name),
		queryFn: () => trpcClient.stacks.storage.list.query({ name: stack.name }),
	});
	const backup = useQuery({
		queryKey: dockerStackKey(stack.name),
		queryFn: () =>
			trpcClient.backups.docker.stack.get.query({ name: stack.name }),
		enabled: features.backups,
		retry: false,
	});
	const data = useStackData(
		stack.name,
		!stack.box || stack.box === "local",
	).data;
	const [adding, setAdding] = useState(false);
	const [editing, setEditing] = useState<MountView | null>(null);
	const [browsing, setBrowsing] = useState<string | null>(null);
	const [removing, setRemoving] = useState<MountView | null>(null);
	const [pending, setPending] = useState(false);
	const [redeploy, setRedeploy] = useState(false);

	const refresh = () => {
		void queryClient.invalidateQueries({
			queryKey: stackStorageKey(stack.name),
		});
		void queryClient.invalidateQueries({
			queryKey: stackDetailKey(stack.name),
		});
		refreshVolumes(queryClient);
	};
	const remove = async (m: MountView) => {
		try {
			await trpcClient.stacks.storage.removeMount.mutate({
				name: stack.name,
				service: m.service,
				target: m.target,
			});
			setPending(true);
			refresh();
			toast("Mount removed", { kind: "success", sub: "Applies on redeploy" });
		} catch (error) {
			toast.error(`Could not remove the mount from ${stack.name}`, error);
		}
	};

	if (storage.isLoadingError) {
		return (
			<Banner
				kind="error"
				title="Could not read the storage"
				action={<RetryButton onClick={() => void storage.refetch()} />}
			>
				{messageOf(storage.error)}
			</Banner>
		);
	}
	if (!storage.data) {
		return <Skeleton kind="rows" lines={3} />;
	}
	// an old copy of the app's data is on the card above, not among what the app uses
	const volumes = storage.data.volumes.filter(
		(v) => !v.data || v.data.state === "used",
	);
	/** The data this mount of the compose file has elsewhere now, by neod's override. */
	const movedTo = (m: MountView) =>
		data?.items.find(
			(i) =>
				!i.home &&
				i.uses.some((u) => u.service === m.service && u.target === m.target),
		);
	const mounts = storage.data.mounts.filter(
		(m) =>
			m.kind !== "volume" &&
			m.kind !== "nfs-volume" &&
			movedTo(m) === undefined,
	);
	const hidden = (m: MountView) => (m.kind === "nas" ? !features.nas : false);
	const binds = mounts.filter((m) => !hidden(m));
	const mountOfVolume = (v: DockerVolume) =>
		storage.data.mounts.find(
			(m) =>
				(m.kind === "volume" || m.kind === "nfs-volume") && m.source === v.name,
		) ??
		storage.data.mounts.find(
			(m) => v.data !== undefined && movedTo(m)?.name === v.data.name,
		);
	const diskAway = stack.state === "waiting-disk";
	const bad = binds
		.map((m) => ({ m, s: mountState(m, diskAway) }))
		.filter((x) => x.s.kind === "warn" || x.s.kind === "bad");
	const total = volumes.reduce((n, v) => n + (v.sizeBytes ?? 0), 0);
	const backupOf = (v: DockerVolume) =>
		backup.data?.volumes.find((b) => b.name === v.name)?.enabled ?? false;

	/** Folders added in neo are edited here; a mount of the compose file is changed where that file is written. */
	const editItems = (m: MountView): MenuItem[] => {
		if (m.origin === "neo" && m.kind !== "bind") return [];
		return [
			m.origin === "compose" && stack.sourceSpec.kind === "inline"
				? {
						label: "Edit",
						icon: "edit",
						href: stackHref(stack.name, "compose"),
					}
				: { label: "Edit", icon: "edit", onSelect: () => setEditing(m) },
		];
	};
	const mountMenu = (m: MountView): MenuItem[] => [
		m.kind === "bind" || m.kind === "nas"
			? {
					label: "Open in Terminal",
					icon: "terminal",
					href: terminalHref({ cwd: m.source ?? undefined }),
				}
			: {
					label: "Copy path",
					icon: "copy",
					onSelect: () => void copyText(m.target),
				},
		{
			label: "Copy path",
			icon: "copy",
			onSelect: () => void copyText(m.source ?? m.target),
		},
		{ divider: true },
		...editItems(m),
		...(m.origin === "neo"
			? [
					{
						label: "Remove mount",
						icon: "trash" as const,
						danger: true,
						onSelect: () => setRemoving(m),
					},
				]
			: []),
	];
	const volumeMenu = (v: DockerVolume): MenuItem[] => [
		{
			label: "Browse files…",
			icon: "folder",
			onSelect: () => setBrowsing(v.name),
		},
		{ label: "Copy name", icon: "copy", onSelect: () => void copyText(v.name) },
	];

	return (
		<>
			{pending ? (
				<div className="mb12 dkr-ban">
					<Banner
						kind="info"
						title="Applies on redeploy"
						action={
							<Button
								size="sm"
								variant="primary"
								icon="rocket"
								onClick={() => setRedeploy(true)}
							>
								Redeploy now
							</Button>
						}
					>
						Mounts you added are stored in neod's override file and are merged
						when the stack is deployed.
					</Banner>
				</div>
			) : null}
			{diskAway ? (
				<div className="mb12 dkr-ban">
					<Banner kind="warn" title="Waiting for a disk">
						A folder of this stack is on a data disk that is not connected. The
						stack starts when the disk is back.
					</Banner>
				</div>
			) : null}
			{stack.state === "waiting-nas" ? (
				<div className="mb12 dkr-ban">
					<Banner kind="warn" title="Waiting for the NAS">
						A mounted NAS folder is offline. The stack does not start on an
						empty folder; it starts when the share is back.
					</Banner>
				</div>
			) : null}
			{bad.map(({ m, s }) => (
				<div className="mb12 dkr-ban" key={rowKey(m)}>
					<Banner
						kind={s.kind === "bad" ? "error" : "warn"}
						title={`${s.label}: ${m.source ?? m.target}`}
					>
						{s.kind === "bad"
							? "The NAS share is not mounted, so the service would start with an empty folder. Reconnect it under Settings."
							: "The folder does not exist. The deploy would create it owned by root. Pick an existing folder or create it first."}
					</Banner>
				</div>
			))}
			<DataCard stack={stack} />
			<Section
				title="Named volumes"
				count={volumes.length}
				sub={total ? formatSize(total) : undefined}
				actions={
					<Button
						size="sm"
						variant="primary"
						icon="plus"
						onClick={() => setAdding(true)}
					>
						Add mount
					</Button>
				}
			/>
			{features.backups ? (
				<div className="mb12">
					<ItemSummary itemId={stackItemId(stack.id)} label={stack.name} />
				</div>
			) : null}
			{volumes.length === 0 ? (
				<Card>
					<Empty
						icon="database"
						title="No named volumes"
						text="This stack stores nothing in Docker volumes. Add one to persist data between deploys."
						actions={
							<Button icon="plus" onClick={() => setAdding(true)}>
								Add mount
							</Button>
						}
					/>
				</Card>
			) : wide ? (
				<Table
					rows={volumes}
					rowKey={(v) => v.name}
					columns={[
						{
							key: "name",
							label: "Volume",
							render: (v) => (
								<div className="cell-name">
									<Tile icon="database" />
									<div className="name-2">
										<b className="mono">{v.data?.name ?? v.name}</b>
										<span>
											{v.data ? `on ${v.data.placeName} · ` : ""}
											{mountOfVolume(v)?.origin === "neo"
												? "added in neod"
												: "compose"}
										</span>
									</div>
								</div>
							),
						},
						{
							key: "path",
							label: "Mount path",
							render: (v) => (
								<span className="mono t12">
									{mountOfVolume(v)?.target ?? "-"}
									{mountOfVolume(v)?.readOnly ? (
										<span className="dim"> ro</span>
									) : null}
								</span>
							),
						},
						{
							key: "size",
							label: "Size",
							width: "80px",
							render: (v) => (
								<span className="mono">{formatVolumeSize(v.sizeBytes)}</span>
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
						...(features.backups
							? [
									{
										key: "backup",
										label: "Backup",
										width: "90px",
										render: (v: DockerVolume) => (
											<Badge kind={backupOf(v) ? "success" : "neutral"}>
												{backupOf(v) ? "Included" : "Off"}
											</Badge>
										),
									},
									{
										key: "last",
										label: "Last backup",
										width: "150px",
										render: (v: DockerVolume) =>
											v.backup?.lastAt ? (
												<div className="dkr-ld">
													<b>
														{formatWhen(v.backup.lastAt, Date.now(), timeZone)}
													</b>
													<span>
														{v.backup.lastResult === "failed"
															? "failed"
															: "succeeded"}
													</span>
												</div>
											) : (
												<span className="dim">
													{backupOf(v) ? "scheduled" : "off"}
												</span>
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
								<Kebab items={volumeMenu(v)} label={`Actions for ${v.name}`} />
							),
						},
					]}
				/>
			) : (
				<div className="card tbl-card">
					<div className="list">
						{volumes.map((v) => (
							<div className="lrow" key={v.name}>
								<Tile icon="database" />
								<div className="name-2">
									<b className="mono" style={{ fontSize: 13 }}>
										{v.data?.name ?? v.name}
									</b>
									<span className="mono">
										{mountOfVolume(v)?.target ?? "-"}
									</span>
									<span>
										{v.data ? `on ${v.data.placeName} · ` : ""}
										{formatVolumeSize(v.sizeBytes)}
										{features.backups
											? backupOf(v)
												? " · backed up nightly"
												: " · no backup"
											: ""}
									</span>
								</div>
								<Kebab items={volumeMenu(v)} label={`Actions for ${v.name}`} />
							</div>
						))}
					</div>
				</div>
			)}
			<Section
				title="Bind mounts"
				count={binds.length}
				sub="host folders and the NAS"
				actions={
					<Button size="sm" icon="terminal" asChild>
						<NavLink href={terminalHref({ cwd: stack.projectDir })}>
							Open project folder
						</NavLink>
					</Button>
				}
			/>
			{binds.length === 0 ? (
				<Card>
					<Empty
						icon="folder"
						title="No bind mounts"
						text="Mount a folder from the host or the NAS into a container, for example your media library."
						actions={
							<Button icon="plus" onClick={() => setAdding(true)}>
								Add mount
							</Button>
						}
					/>
				</Card>
			) : wide ? (
				<Table
					rows={binds}
					rowKey={rowKey}
					columns={[
						{
							key: "host",
							label: "Host path",
							render: (m) => (
								<div className="cell-name">
									<Tile icon={m.kind === "nas" ? "hard-drive" : "folder"} />
									<div className="name-2">
										<b className="mono" style={{ fontSize: 12.5 }}>
											{m.source ?? m.kind}
										</b>
										<span>
											{m.origin === "neo" ? "added in neod" : "compose"}
										</span>
									</div>
								</div>
							),
						},
						{
							key: "arrow",
							srLabel: "to",
							width: "28px",
							render: () => (
								<span className="dim">
									<Icon name="arrow-right" size="sm" />
								</span>
							),
						},
						{
							key: "target",
							label: "In container",
							render: (m) => <span className="mono t12">{m.target}</span>,
						},
						{
							key: "mode",
							label: "Mode",
							width: "70px",
							render: (m) => (
								<Badge kind={m.readOnly ? "outline" : "info"} sq>
									{m.readOnly ? "ro" : "rw"}
								</Badge>
							),
						},
						{
							key: "check",
							label: "Check",
							width: "170px",
							render: (m) => {
								const s = mountState(m, diskAway);
								return (
									<span className={`dkr-chk is-${s.kind}`}>
										<Icon name={CHECK_ICON[s.kind]} size="sm" />
										{s.label}
									</span>
								);
							},
						},
						{
							key: "actions",
							srLabel: "Actions",
							width: "60px",
							align: "r" as const,
							render: (m) => (
								<Kebab
									items={mountMenu(m)}
									label={`Actions for ${m.source ?? m.target}`}
								/>
							),
						},
					]}
				/>
			) : (
				<div className="card tbl-card">
					<div className="list">
						{binds.map((m) => {
							const s = mountState(m, diskAway);
							return (
								<div className="lrow" key={rowKey(m)}>
									<Tile icon={m.kind === "nas" ? "hard-drive" : "folder"} />
									<div className="name-2">
										<b
											className="mono"
											style={{
												fontSize: 12.5,
												whiteSpace: "normal",
												wordBreak: "break-all",
											}}
										>
											{m.source ?? m.kind}
										</b>
										<span className="mono">
											→ {m.target} · {m.readOnly ? "ro" : "rw"}
										</span>
										<span className={`dkr-chk is-${s.kind}`}>
											<Icon name={CHECK_ICON[s.kind]} size="sm" />
											{s.label}
										</span>
									</div>
									<Kebab
										items={mountMenu(m)}
										label={`Actions for ${m.source ?? m.target}`}
									/>
								</div>
							);
						})}
					</div>
				</div>
			)}
			<p className="dkr-foot">
				<Icon name="info" size="sm" />
				Project folder <span className="mono">{stack.projectDir}</span> · mounts
				added here do not rewrite your compose file.
			</p>
			{browsing ? (
				<VolumeBrowserDialog
					volume={browsing}
					onClose={() => setBrowsing(null)}
				/>
			) : null}
			{adding ? (
				<AddMountDialog
					stack={stack}
					onClose={() => setAdding(false)}
					onAdded={() => {
						setPending(true);
						refresh();
						toast("Mount added", {
							kind: "success",
							sub: "Applies on the next redeploy",
						});
					}}
				/>
			) : null}
			{editing ? (
				<EditMountDialog
					stack={stack}
					mount={editing}
					onClose={() => setEditing(null)}
					onSaved={() => {
						setPending(true);
						refresh();
						toast("Mount saved", {
							kind: "success",
							sub: "Applies on the next redeploy",
						});
					}}
				/>
			) : null}
			{removing ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setRemoving(null)}
					title="Remove this mount?"
					icon="trash"
					tone="bad"
					size="sm"
					footer={
						<>
							<Button onClick={() => setRemoving(null)}>Cancel</Button>
							<Button
								variant="danger"
								solid
								onClick={() => {
									const m = removing;
									setRemoving(null);
									void remove(m);
								}}
							>
								Remove mount
							</Button>
						</>
					}
				>
					<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
						{removing.source ?? removing.target} will no longer be mounted at{" "}
						{removing.target} after the next redeploy. Files on the host are not
						touched.
					</p>
				</Dialog>
			) : null}
			{redeploy ? (
				<DeployDialog
					name={stack.name}
					open
					onOpenChange={(open) => {
						if (!open) {
							setRedeploy(false);
							setPending(false);
							refresh();
						}
					}}
				/>
			) : null}
		</>
	);
}
