import { type ImageInfo, isLocalImageRef } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { useContext, useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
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
import {
	awayReason,
	BoxConfirmDialog,
	boxName,
	boxOf,
	DockerBoxFilter,
	DockerBoxNotes,
	held,
	keyOf,
	NoBuildContext,
	onBox,
	onItsBox,
	useBoxFilter,
} from "@/features/docker/boxes";
import {
	formatAgo,
	formatSize,
	imageProjectHref,
} from "@/features/docker/format";
import { FromDockerfileDialog } from "@/features/docker/images/FromDockerfileDialog";
import {
	imagesOf,
	PruneDialog,
	prunableRows,
} from "@/features/docker/lists/PruneDialog";
import { PullDialog } from "@/features/docker/lists/PullDialog";
import { RegistriesCard } from "@/features/docker/lists/RegistriesCard";
import { UsedBy } from "@/features/docker/lists/StackChip";
import { Stat } from "@/features/docker/lists/Stat";
import { UpdateDialog } from "@/features/docker/lists/UpdateDialog";
import {
	imagesKey,
	useContainers,
	useImageProjects,
	useImages,
} from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { MachineBoxChip } from "@/features/machines/MachineBox";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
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
	const images = useImages({ everywhere: true });
	const boxes = useMachineBoxes();
	const {
		filter: boxFilter,
		setFilter: setBoxFilter,
		inFilter,
	} = useBoxFilter(boxes);
	// the server names no app for an image of another box: its containers there do
	const containers = useContainers({ wanted: boxes.multi }).data ?? [];
	const wide = useWideLayout();
	const toast = useToast();
	const queryClient = useQueryClient();
	const router = useRouter();
	const search = useRouterState({
		select: (s) => s.location.search as unknown as Record<string, unknown>,
	});
	const [filter, setFilter] = useState<Filter>("all");
	const [query, setQuery] = useState("");
	/**
	 * What the pull dialog opens with: the name, and the box of the row or of the filter. The box is kept here: a dialog that
	 * comes up again (the list is read anew when a box is removed) is still about the box it showed.
	 */
	const [pulling, setPulling] = useState<{ ref: string; box: string } | null>(
		search.pull ? { ref: "", box: "local" } : null,
	);
	const filterBox = boxFilter === "all" ? "local" : boxFilter;
	/** What could be pruned when the prune dialog was opened. */
	const [pruning, setPruning] = useState<ImageInfo[] | null>(null);
	const [creating, setCreating] = useState(Boolean(search.dockerfile));
	const go = useGo();
	const projects = useImageProjects().data ?? [];
	const [updating, setUpdating] = useState<ImageInfo | null>(null);
	/** The row "Remove image" was asked for, and the rows its image had then: it takes all of its names with it. */
	const [removing, setRemoving] = useState<{
		image: ImageInfo;
		rows: Set<string>;
	} | null>(null);

	// `?pull=1` (the header's "Pull image") opens the dialog once and leaves the URL clean.
	useEffect(() => {
		if (search.pull) {
			setPulling((open) => open ?? { ref: "", box: filterBox });
			router.history.replace("/docker/images");
		}
	}, [search.pull, router, filterBox]);

	// images are built on this server; with the filter on another box the new one would not show
	const noBuildOn =
		filterBox === "local" ? undefined : boxName({ box: filterBox }, boxes);
	const sayNoBuild = useContext(NoBuildContext);
	useEffect(() => {
		sayNoBuild(noBuildOn);
		return () => sayNoBuild(undefined);
	}, [sayNoBuild, noBuildOn]);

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
	const total = imagesOf(all).reduce((n, i) => n + i.sizeBytes, 0);
	const away = (i: ImageInfo) => awayReason(i, boxes);
	/** The apps that use an image: for another box, those of the containers there that were made from it. */
	const usedBy = (i: ImageInfo): string[] => {
		if (boxOf(i) === "local") return i.usedBy;
		const ref = `${i.repo}:${i.tag}`;
		const apps = containers.flatMap((c) =>
			c.box === i.box && c.image === ref && c.stack ? [c.stack] : [],
		);
		return [...new Set([...i.usedBy, ...apps])].sort();
	};
	/** The containers of an image that no app accounts for, as words. */
	const heldBy = (i: ImageInfo): string | undefined =>
		i.containers > 0 && usedBy(i).length === 0
			? `${i.containers} container${i.containers === 1 ? "" : "s"}`
			: undefined;
	/** The rows of the image of a row, one for each of its names. */
	const namesOf = (i: ImageInfo) => all.filter((o) => keyOf(o) === keyOf(i));
	const q = query.trim().toLowerCase();
	const rows = all.filter(
		(i) =>
			inFilter(i) &&
			(!q ||
				`${nameOf(i)}:${i.tag ?? ""} ${usedBy(i).join(" ")}`
					.toLowerCase()
					.includes(q)) &&
			(filter === "all" ||
				(filter === "unused" && unusedOf(i)) ||
				(filter === "updates" && hasUpdate(i))),
	);
	const prunable = all.filter((i) => inFilter(i) && !away(i));
	// a prune leaves a box that is away alone: nothing of it can be reclaimed now
	const reclaimable = imagesOf(prunableRows(all).filter((i) => !away(i)));
	const notCounted = [
		...new Set(unused.filter(away).map((i) => boxName(i, boxes))),
	].join(", ");
	// the update check asks about this server's images only
	const unchecked = [
		...new Set(
			all.filter((i) => boxOf(i) !== "local").map((i) => boxName(i, boxes)),
		),
	].join(", ");
	const rowKey = (i: ImageInfo) => `${keyOf(i)} ${i.repo}:${i.tag}`;
	const boxChip = (i: ImageInfo) => (
		<MachineBoxChip machine={{ box: boxOf(i) }} boxes={boxes} />
	);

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

	/** `repo:tag`, with the box of an image that is not on this server. */
	const tagged = (i: ImageInfo) =>
		onBox(`${nameOf(i)}:${i.tag ?? "latest"}`, i, boxes);

	const removeImage = useOptimisticMutation<unknown, ImageInfo>({
		mutationFn: (i) =>
			trpcClient.docker.images.remove.mutate({ id: i.id, ...onItsBox(i) }),
		updates: [
			{
				queryKey: imagesKey,
				// the same image on another box stays
				updater: (list: ImageInfo[], i) =>
					list.filter((x) => keyOf(x) !== keyOf(i)),
			},
		],
		errorTitle: (i) => `Could not remove ${tagged(i)}`,
		// The confirm dialog waits for the answer and shows a refusal inline.
		toastOnError: false,
		onSuccess: (_data, i) =>
			toast(`${tagged(i)} removed`, {
				kind: "success",
				sub: `${formatSize(i.sizeBytes)} freed`,
			}),
	});
	/** Why the image cannot be removed: a container was made from one of its names. */
	const inUseBy = (i: ImageInfo): string | undefined => {
		const apps = [...new Set(namesOf(i).flatMap(usedBy))].sort();
		return apps.length ? apps.join(", ") : namesOf(i).map(heldBy).find(Boolean);
	};
	// `usedBy` too: another box's containers may say it before its image list does
	const inUse = (i: ImageInfo) =>
		namesOf(i).some((o) => o.containers > 0 || usedBy(o).length > 0);
	const menu = (i: ImageInfo): MenuItem[] => [
		{
			label: "Pull again",
			icon: "download",
			disabled: !i.repo || isLocal(i),
			onSelect: () =>
				setPulling({
					ref: `${i.repo}:${i.tag ?? "latest"}`,
					box: boxOf(i),
				}),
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
			label: inUseBy(i)
				? `In use by ${inUseBy(i)}`
				: // Docker removes no image by its id while it has more than one name
					namesOf(i).length > 1
					? `Has ${namesOf(i).length} names: Prune unused removes them`
					: "Remove image",
			icon: "trash",
			danger: !inUse(i) && namesOf(i).length === 1,
			disabled: inUse(i) || namesOf(i).length > 1,
			onSelect: () =>
				setRemoving({ image: i, rows: new Set(namesOf(i).map(rowKey)) }),
		},
	];

	/** The row's menu; for a box that is away a button that says why there is none. */
	const actions = (i: ImageInfo) => {
		const reason = away(i);
		const label = `Actions for ${onBox(nameOf(i), i, boxes)}`;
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
			<Kebab items={menu(i)} label={label} />
		);
	};

	const listed = new Map(all.map((i) => [rowKey(i), i]));
	const stillListed = (i: ImageInfo) => listed.get(rowKey(i));
	const toRemove =
		removing &&
		held([removing.image], stillListed, boxes, tagged, (i) => {
			if (!stillListed(i)) return "gone";
			if (inUse(i)) return "in use";
			return namesOf(i).every((o) => removing.rows.has(rowKey(o)))
				? undefined
				: "tagged again";
		});

	const noBuild = noBuildOn
		? `Building images on ${noBuildOn} comes in a later version.`
		: undefined;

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
					sub={`${formatSize(reclaimable.reduce((n, i) => n + i.sizeBytes, 0))} reclaimable${notCounted ? `, ${notCounted} not counted` : ""}`}
					tone={unused.length ? "warn" : undefined}
				/>
				<Stat
					k="Updates"
					v={updates.length}
					sub={
						firstUpdate
							? `${nameOf(firstUpdate).split("/").pop()}:${firstUpdate.tag ?? "latest"}`
							: unchecked
								? `${unchecked} not checked`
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
							disabled={prunableRows(prunable).length === 0}
							onClick={() => setPruning(prunable)}
						>
							Prune unused
						</Button>
						<Button
							size="sm"
							icon="package"
							disabledReason={noBuild}
							onClick={() => setCreating(true)}
						>
							From Dockerfile
						</Button>
						<Button
							size="sm"
							variant="primary"
							icon="download"
							onClick={() => setPulling({ ref: "", box: filterBox })}
						>
							Pull image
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
					list="images"
					filter={boxFilter}
				/>
			</div>
			<div className={boxes.multi ? "mt12 bx-tbl" : "mt12"}>
				{wide ? (
					<Table
						rows={rows}
						rowKey={rowKey}
						rowAttrs={(i) => ({ "data-off": away(i) ? "" : undefined })}
						empty={empty}
						columns={[
							{
								key: "image",
								label: "Image",
								render: (i) => (
									<div className="cell-name">
										<Tile icon="package" />
										<div className="name-2">
											{boxes.multi ? (
												<div className="bx-nl">
													<b className="mono">{nameOf(i)}</b>
													{boxChip(i)}
												</div>
											) : (
												<b className="mono">{nameOf(i)}</b>
											)}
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
								render: (i) =>
									heldBy(i) ? (
										<span className="dim">{heldBy(i)}</span>
									) : (
										<UsedBy stacks={usedBy(i)} />
									),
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
										{actions(i)}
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
										<div
											className={`lrow${away(i) ? " is-off" : ""}`}
											key={rowKey(i)}
										>
											<Tile icon="package" />
											<div className="name-2">
												<b className="mono" style={{ fontSize: 13 }}>
													{nameOf(i).split("/").pop()}:{i.tag ?? "none"}
												</b>
												<span>
													{formatSize(i.sizeBytes)} ·{" "}
													{usedBy(i).length
														? usedBy(i).join(", ")
														: (heldBy(i) ?? "unused")}
												</span>
												{boxChip(i)}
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
											{actions(i)}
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
				<PullDialog
					prefill={pulling.ref}
					box={pulling.box}
					boxes={boxes}
					onBoxChange={(box) => setPulling((open) => open && { ...open, box })}
					onClose={() => setPulling(null)}
				/>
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
				<PruneDialog
					opened={pruning}
					images={all}
					boxes={boxes}
					onClose={() => setPruning(null)}
				/>
			) : null}
			{updating ? (
				<UpdateDialog image={updating} onClose={() => setUpdating(null)} />
			) : null}
			{removing ? (
				<BoxConfirmDialog
					open
					onOpenChange={(open) => !open && setRemoving(null)}
					why={toRemove?.why}
					title={`Remove ${tagged(removing.image)}?`}
					confirmLabel="Remove image"
					danger
					message={`The image is not used by any stack. It will be removed from ${boxOf(removing.image) === "local" ? "the host" : boxName(removing.image, boxes)} and can be pulled again later (${formatSize(removing.image.sizeBytes)}).`}
					onConfirm={() => removeImage.mutateAsync(removing.image)}
				/>
			) : null}
		</>
	);
}
