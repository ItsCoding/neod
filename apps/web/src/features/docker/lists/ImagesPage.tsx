import { type ImageInfo, isLocalImageRef } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { Table, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import {
	formatAgo,
	formatSize,
	imageProjectHref,
} from "@/features/docker/format";
import { FromDockerfileDialog } from "@/features/docker/images/FromDockerfileDialog";
import { PruneDialog } from "@/features/docker/lists/PruneDialog";
import { PullDialog } from "@/features/docker/lists/PullDialog";
import { RegistriesCard } from "@/features/docker/lists/RegistriesCard";
import { UsedBy } from "@/features/docker/lists/StackChip";
import { Stat } from "@/features/docker/lists/Stat";
import { UpdateDialog } from "@/features/docker/lists/UpdateDialog";
import {
	imagesKey,
	useImageProjects,
	useImages,
} from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { useWideLayout } from "@/features/native/app-host";
import { formatDateTime } from "@/lib/format";
import { useOptimisticMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";

type Filter = "all" | "updates" | "unused";

const nameOf = (i: ImageInfo) => i.repo ?? "<none>";
/** An image neo built on this host: nothing to pull, an "update" is a newer build. */
const isLocal = (i: ImageInfo) => i.repo !== null && isLocalImageRef(i.repo);
const unusedOf = (i: ImageInfo) => i.usedBy.length === 0 && i.containers === 0;
const hasUpdate = (i: ImageInfo) => i.update?.available === true;

export function ImagesPage() {
	const images = useImages();
	const wide = useWideLayout();
	const toast = useToast();
	const queryClient = useQueryClient();
	const router = useRouter();
	const search = useRouterState({
		select: (s) => s.location.search as unknown as Record<string, unknown>,
	});
	const [filter, setFilter] = useState<Filter>("all");
	const [query, setQuery] = useState("");
	const [pulling, setPulling] = useState<string | null>(
		search.pull ? "" : null,
	);
	const [pruning, setPruning] = useState(false);
	const [creating, setCreating] = useState(Boolean(search.dockerfile));
	const go = useGo();
	const projects = useImageProjects().data ?? [];
	const [updating, setUpdating] = useState<ImageInfo | null>(null);
	const [removing, setRemoving] = useState<ImageInfo | null>(null);

	// `?pull=1` (the header's "Pull image") opens the dialog once and leaves the URL clean.
	useEffect(() => {
		if (search.pull) {
			setPulling("");
			router.history.replace("/docker/images");
		}
	}, [search.pull, router]);

	// `?dockerfile=1` (the title bar's "From Dockerfile") does the same for that dialog.
	useEffect(() => {
		if (search.dockerfile) {
			setCreating(true);
			router.history.replace("/docker/images");
		}
	}, [search.dockerfile, router]);

	const all = images.data ?? [];
	const unused = all.filter(unusedOf);
	const updates = all.filter(hasUpdate);
	const total = all.reduce((n, i) => n + i.sizeBytes, 0);
	const rows = useMemo(() => {
		const q = query.trim().toLowerCase();
		return all.filter(
			(i) =>
				(!q ||
					`${nameOf(i)}:${i.tag ?? ""} ${i.usedBy.join(" ")}`
						.toLowerCase()
						.includes(q)) &&
				(filter === "all" ||
					(filter === "unused" && unusedOf(i)) ||
					(filter === "updates" && hasUpdate(i))),
		);
	}, [all, query, filter]);

	const [checking, setChecking] = useState(false);
	// Asks the registries which tags moved (the server also does it by itself every six hours).
	const checkUpdates = async () => {
		setChecking(true);
		try {
			const checked = await trpcClient.docker.images.checkUpdates.mutate();
			await queryClient.invalidateQueries({ queryKey: imagesKey });
			const found = (checked ?? []).filter(hasUpdate).length;
			toast(
				`Checked ${checked?.length ?? 0} image${checked?.length === 1 ? "" : "s"}: ${
					found === 0
						? "all up to date"
						: `${found} update${found === 1 ? "" : "s"}`
				}`,
				{ kind: found === 0 ? "success" : "info" },
			);
		} catch (error) {
			toast.error("Could not check for updates", error);
		} finally {
			setChecking(false);
		}
	};

	const removeImage = useOptimisticMutation<unknown, ImageInfo>({
		mutationFn: (i) => trpcClient.docker.images.remove.mutate({ id: i.id }),
		updates: [
			{
				queryKey: imagesKey,
				updater: (list: ImageInfo[], i) => list.filter((x) => x.id !== i.id),
			},
		],
		errorTitle: (i) => `Could not remove ${nameOf(i)}:${i.tag ?? "latest"}`,
		// The confirm dialog waits for the answer and shows a refusal inline.
		toastOnError: false,
		onSuccess: (_data, i) =>
			toast(`${nameOf(i)}:${i.tag ?? "latest"} removed`, {
				kind: "success",
				sub: `${formatSize(i.sizeBytes)} freed`,
			}),
	});
	const menu = (i: ImageInfo): MenuItem[] => [
		{
			label: "Pull again",
			icon: "download",
			disabled: !i.repo || isLocal(i),
			onSelect: () => setPulling(`${i.repo}:${i.tag ?? "latest"}`),
		},
		...(hasUpdate(i)
			? [
					{
						label: isLocal(i) ? "Redeploy…" : "Update…",
						icon: "rocket" as const,
						onSelect: () => setUpdating(i),
					},
				]
			: []),
		{ divider: true },
		{
			label: i.usedBy.length
				? `In use by ${i.usedBy.join(", ")}`
				: "Remove image",
			icon: "trash",
			danger: i.usedBy.length === 0,
			disabled: i.usedBy.length > 0 || i.containers > 0,
			onSelect: () => setRemoving(i),
		},
	];

	const firstUpdate = updates[0];
	if (images.isError && all.length === 0) {
		return (
			<Banner
				kind="error"
				title="Could not load the images"
				action={<RetryButton onClick={() => void images.refetch()} />}
			>
				{messageOf(images.error, "The host did not answer.")}
			</Banner>
		);
	}
	if (!images.data) {
		return <Skeleton kind="rows" lines={5} />;
	}
	const lastChecked = all.reduce(
		(latest, i) => Math.max(latest, i.update?.checkedAt ?? 0),
		0,
	);
	const empty = (
		<Empty
			icon="package"
			title="No images match"
			text="Pull an image or clear the filter."
		/>
	);

	return (
		<>
			<div className="dkr-stats">
				<Stat k="Images" v={all.length} sub={`${formatSize(total)} on disk`} />
				<Stat k="In use" v={all.length - unused.length} sub="by containers" />
				<Stat
					k="Unused"
					v={unused.length}
					sub={`${formatSize(unused.reduce((n, i) => n + i.sizeBytes, 0))} reclaimable`}
					tone={unused.length ? "warn" : undefined}
				/>
				<Stat
					k="Updates"
					v={updates.length}
					sub={
						firstUpdate
							? `${nameOf(firstUpdate).split("/").pop()}:${firstUpdate.tag ?? "latest"}`
							: "everything is current"
					}
					tone={updates.length ? "info" : undefined}
				/>
			</div>
			{firstUpdate ? (
				<div className="mt16 dkr-ban">
					<Banner
						kind="info"
						title={
							isLocal(firstUpdate)
								? `Newer local build available for ${nameOf(firstUpdate)}`
								: `Update available for ${nameOf(firstUpdate)}`
						}
						action={
							<Button
								size="sm"
								variant="primary"
								icon="rocket"
								onClick={() => setUpdating(firstUpdate)}
							>
								{isLocal(firstUpdate)
									? "Redeploy stacks"
									: "Update and redeploy"}
							</Button>
						}
					>
						<span className="mono">{firstUpdate.tag ?? "latest"}</span>{" "}
						{isLocal(firstUpdate) ? "was built again" : "has a newer image"} ·
						used by{" "}
						{firstUpdate.usedBy.length
							? firstUpdate.usedBy.join(", ")
							: "no stack"}
						.{" "}
						{isLocal(firstUpdate)
							? "Redeploying recreates the containers; nothing is pulled."
							: "Updating pulls it and recreates the containers."}
					</Banner>
				</div>
			) : null}
			<div className="mt16">
				<div className="dkr-tools">
					<div className="dkr-search">
						<Input
							type="search"
							icon="search"
							value={query}
							placeholder="Search images or stacks…"
							aria-label="Search images"
							onChange={(e) => setQuery(e.target.value)}
						/>
					</div>
					<Segmented
						label="Filter images"
						value={filter}
						onValueChange={(v) => setFilter(v as Filter)}
						options={[
							{ value: "all", label: "All" },
							{ value: "updates", label: "Updates", count: updates.length },
							{ value: "unused", label: "Unused", count: unused.length },
						]}
					/>
					<span className="dkr-tool-r">
						{lastChecked > 0 ? (
							<span className="t3 t12">
								Last checked {formatDateTime(lastChecked)}
							</span>
						) : null}
						<Button
							size="sm"
							icon="refresh"
							loading={checking}
							onClick={() => void checkUpdates()}
						>
							Check for updates
						</Button>
						<Button
							size="sm"
							icon="trash"
							disabled={unused.length === 0}
							onClick={() => setPruning(true)}
						>
							Prune unused
						</Button>
						<Button size="sm" icon="package" onClick={() => setCreating(true)}>
							From Dockerfile
						</Button>
						<Button
							size="sm"
							variant="primary"
							icon="download"
							onClick={() => setPulling("")}
						>
							Pull image
						</Button>
					</span>
				</div>
			</div>
			<div className="mt12">
				{wide ? (
					<Table
						rows={rows}
						rowKey={(i) => i.id}
						empty={empty}
						columns={[
							{
								key: "image",
								label: "Image",
								render: (i) => (
									<div className="cell-name">
										<Tile icon="package" />
										<div className="name-2">
											<b className="mono">{nameOf(i)}</b>
											<span className="mono">:{i.tag ?? "none"}</span>
										</div>
									</div>
								),
							},
							{
								key: "id",
								label: "Image ID",
								width: "120px",
								render: (i) => (
									<span className="mono dim">
										{i.id.replace("sha256:", "").slice(0, 12)}
									</span>
								),
							},
							{
								key: "size",
								label: "Size",
								width: "90px",
								render: (i) => (
									<span className="mono">{formatSize(i.sizeBytes)}</span>
								),
							},
							{
								key: "created",
								label: "Created",
								width: "100px",
								render: (i) => (
									<span className="dim">
										{i.createdAt ? formatAgo(i.createdAt) : "—"}
									</span>
								),
							},
							{
								key: "used",
								label: "Used by",
								render: (i) => <UsedBy stacks={i.usedBy} />,
							},
							{
								key: "actions",
								srLabel: "Actions",
								width: "178px",
								align: "r",
								render: (i) => (
									<div className="cell-actions">
										{hasUpdate(i) ? (
											<button
												type="button"
												className="dkr-upd"
												onClick={() => setUpdating(i)}
											>
												<Icon name="arrows-up-down" size="xs" />
												{isLocal(i) ? "Redeploy" : "Update"}
											</button>
										) : null}
										<Kebab items={menu(i)} label={`Actions for ${nameOf(i)}`} />
									</div>
								),
							},
						]}
					/>
				) : (
					<div className="card tbl-card">
						<div className="list">
							{rows.length === 0
								? empty
								: rows.map((i) => (
										<div className="lrow" key={i.id}>
											<Tile icon="package" />
											<div className="name-2">
												<b className="mono" style={{ fontSize: 13 }}>
													{nameOf(i).split("/").pop()}:{i.tag ?? "none"}
												</b>
												<span>
													{formatSize(i.sizeBytes)} ·{" "}
													{i.usedBy.length ? i.usedBy.join(", ") : "unused"}
												</span>
											</div>
											{hasUpdate(i) ? (
												<button
													type="button"
													className="dkr-upd"
													onClick={() => setUpdating(i)}
												>
													<Icon name="arrows-up-down" size="xs" />
													{isLocal(i) ? "Redeploy" : "Update"}
												</button>
											) : null}
											<Kebab
												items={menu(i)}
												label={`Actions for ${nameOf(i)}`}
											/>
										</div>
									))}
						</div>
					</div>
				)}
			</div>
			{projects.length > 0 ? (
				<div className="mt24">
					<Card
						title="Image projects"
						subtitle="Built from a Dockerfile on this host"
					>
						<div className="list">
							{projects.map((p) => (
								<div className="lrow dkr-imgproj-row" key={p.id}>
									<Tile icon="package" />
									<div className="name-2">
										<b>
											<NavLink href={imageProjectHref(p.name)}>
												{p.name}
											</NavLink>
										</b>
										<span className="mono">
											{p.latest
												? `local/${p.name}:latest · build #${p.latest.number}`
												: "not built yet"}
										</span>
									</div>
									{p.staleStacks.length > 0 ? (
										<span className="dkr-upd">
											{`${p.staleStacks.length} ${p.staleStacks.length === 1 ? "stack" : "stacks"} on an older build`}
										</span>
									) : null}
								</div>
							))}
						</div>
					</Card>
				</div>
			) : null}
			<div className="mt24">
				<RegistriesCard />
			</div>
			{pulling !== null ? (
				<PullDialog prefill={pulling} onClose={() => setPulling(null)} />
			) : null}
			{creating ? (
				<FromDockerfileDialog
					onClose={() => setCreating(false)}
					onCreated={(name) => {
						setCreating(false);
						go(imageProjectHref(name));
					}}
				/>
			) : null}
			{pruning ? (
				<PruneDialog images={all} onClose={() => setPruning(false)} />
			) : null}
			{updating ? (
				<UpdateDialog image={updating} onClose={() => setUpdating(null)} />
			) : null}
			{removing ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setRemoving(null)}
					title={`Remove ${nameOf(removing)}:${removing.tag ?? "latest"}?`}
					confirmLabel="Remove image"
					danger
					message={`The image is not used by any stack. It will be removed from the host and can be pulled again later (${formatSize(removing.sizeBytes)}).`}
					onConfirm={() => removeImage.mutateAsync(removing)}
				/>
			) : null}
		</>
	);
}
