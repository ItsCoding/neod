import { type IsoImage, type IsoKind, isNasPool } from "@neo/shared";
import { useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { PageHeader } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { type Column, ResponsiveTable, Tile } from "@/components/ui/table";
import { Tabs } from "@/components/ui/tabs";
import { UsageBar } from "@/components/ui/usage-bar";
import { useMachinesChrome } from "@/features/machines/chrome";
import { formatBytes, formatDateTime } from "@/features/machines/format";
import { AddImageDialog } from "@/features/machines/library/AddImageDialog";
import { AttachDialog } from "@/features/machines/library/AttachDialog";
import { DeleteImageDialog } from "@/features/machines/library/DeleteImageDialog";
import {
	boxOfImage,
	copyNote,
	imageKey,
	isWhole,
} from "@/features/machines/library/image-boxes";
import { MachineBoxChip } from "@/features/machines/MachineBox";
import { useIsoList, useUnreadLibraries } from "@/features/machines/queries";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useScreen } from "@/features/native/ScreenChrome";
import { useHostInfo } from "@/lib/host";

const KIND_NAME: Record<IsoKind, string> = {
	installer: "Installer",
	drivers: "Driver disc",
	"disk-image": "Disk image",
	other: "Other",
};

/** " · on the NAS" with the subfolder, and a note while the share does not answer. */
const nasNote = (i: IsoImage): string =>
	isNasPool(i.pool)
		? ` · on the NAS${i.folder ? `, ${i.folder}` : ""}${i.unavailable ? " · not answering" : ""}`
		: "";

const KIND_ICON: Record<IsoKind, IconName> = {
	installer: "cd",
	drivers: "hard-drive",
	"disk-image": "layers",
	other: "file-text",
};

/** The Used-by chips: attached drives and source machines, each a link to the machine. */
function UsedBy({ image }: { image: IsoImage }) {
	if (image.usedBy.length === 0)
		return <span className="dim t12">Not in use</span>;
	return (
		<div className="mch-chips">
			{image.usedBy.map((u) => (
				<NavLink
					key={`${u.machine}-${u.how}`}
					className="badge badge-outline"
					href={`/machines/${encodeURIComponent(u.machine)}`}
					title={u.how === "attached" ? "Attached" : "Source"}
				>
					<Icon name={u.how === "attached" ? "cd" : "check"} size="xs" />
					{u.machine}
				</NavLink>
			))}
		</div>
	);
}

/** The ISO library: the images in `neo-iso`, with what uses them, and the actions per image. */
export function IsoLibraryPage() {
	const isos = useIsoList();
	const boxes = useMachineBoxes();
	const boxName = (i: IsoImage): string | undefined =>
		boxes.multi ? boxes.byId.get(boxOfImage(i))?.name : undefined;
	// an added box that cannot be asked, or whose library cannot be read, has no images in the list: the page says so instead
	// of looking complete
	const others = boxes.multi ? boxes.boxes.filter((b) => b.id !== "local") : [];
	const away = others.filter((b) => b.link !== "online");
	const unread = useUnreadLibraries(
		others.filter((b) => b.link === "online").map((b) => b.id),
	);
	const failed = others.filter((b) => unread.has(b.id));
	const host = useHostInfo();
	const timeZone = host.data?.timeZone;
	const [adding, setAdding] = useState(false);
	const [attaching, setAttaching] = useState<IsoImage | null>(null);
	const [deleting, setDeleting] = useState<IsoImage | null>(null);

	const images = isos.data ?? [];
	const total = images.reduce((sum, i) => sum + i.sizeBytes, 0);
	const kinds = (Object.keys(KIND_NAME) as IsoKind[])
		.map((kind) => ({
			label: KIND_NAME[kind],
			value: images
				.filter((i) => i.kind === kind)
				.reduce((sum, i) => sum + i.sizeBytes, 0),
		}))
		.filter((segment) => segment.value > 0);

	const columns: Column<IsoImage>[] = [
		{
			key: "name",
			label: "Image",
			render: (i) => (
				<div className="cell-name">
					<Tile icon={KIND_ICON[i.kind]} />
					<div className="name-2">
						<b className="mono" title={i.name}>
							{i.name}
						</b>
						{/* the box beside the kind, not a column of its own: the table is narrow in a window */}
						<span className="mch-libsub">
							<span>
								{KIND_NAME[i.kind]}
								{nasNote(i)}
								{copyNote(i)}
							</span>
							{boxes.multi ? (
								<>
									<span aria-hidden="true">·</span>
									<MachineBoxChip
										machine={{ box: boxOfImage(i) }}
										boxes={boxes}
									/>
								</>
							) : null}
						</span>
					</div>
				</div>
			),
		},
		{
			key: "size",
			label: "Size",
			width: "100px",
			render: (i) => <span className="mono">{formatBytes(i.sizeBytes)}</span>,
		},
		{
			key: "added",
			label: "Added",
			width: "140px",
			render: (i) => (
				<span className="muted">
					{i.addedAt === null ? "—" : formatDateTime(i.addedAt, timeZone)}
				</span>
			),
		},
		{
			key: "used",
			label: "Used by",
			width: "230px",
			render: (i) => <UsedBy image={i} />,
		},
	];

	const subtitle = `${images.length} ${images.length === 1 ? "image" : "images"} · ${formatBytes(total)} in the library`;
	const chrome = useMachinesChrome();
	useScreen({
		title: "ISO library",
		subtitle,
		actions: [
			{
				id: "add-image",
				label: "Add image",
				icon: "upload",
				primary: true,
				onSelect: () => setAdding(true),
			},
			{
				id: "new",
				label: "New machine",
				icon: "plus",
				href: "/machines/new",
			},
		],
	});

	return (
		<>
			{chrome.native ? null : (
				<PageHeader
					title="Machines"
					subtitle={subtitle}
					primary={
						<Button
							variant="primary"
							icon="upload"
							onClick={() => setAdding(true)}
						>
							Add image
						</Button>
					}
					actions={[
						{ label: "New machine", icon: "plus", href: "/machines/new" },
					]}
				/>
			)}
			{chrome.ownTabs ? (
				<Tabs
					label="Library sections"
					className="tabs-flush"
					value="library"
					items={[
						{ id: "machines", label: "Machines", href: "/machines" },
						{
							id: "library",
							label: "ISO library",
							href: "/machines/library",
							count: images.length,
						},
					]}
				/>
			) : null}

			{away.length > 0 || failed.length > 0 ? (
				<div className="mb16">
					<Banner kind="info">
						{[
							...away.map((b) =>
								b.link === "offline"
									? `${b.name} is offline.`
									: `${b.name} cannot be asked right now.`,
							),
							...failed.map(
								(b) => `The library of ${b.name} could not be read.`,
							),
						].join(" ")}{" "}
						{away.length + failed.length === 1 ? "Its" : "Their"} images are not
						shown.
					</Banner>
				</div>
			) : null}

			<Card
				title="Library"
				subtitle={
					boxes.multi
						? `${images.length} images on your boxes`
						: `${images.length} images in neo-iso`
				}
			>
				<div className="row between wrap-f g12">
					<span className="row g8">
						<Icon name="cd" />
						<b className="mono">{formatBytes(total)}</b>
						<span className="dim">used by the library</span>
					</span>
					{boxes.multi ? (
						<span className="row g12 wrap-f">
							{boxes.boxes
								.filter(
									(b) =>
										b.id === "local" ||
										(b.link === "online" && !unread.has(b.id)),
								)
								.map((b) => (
									<span key={b.id} className="dim t12">
										{b.name}{" "}
										{formatBytes(
											images
												.filter((i) => boxOfImage(i) === b.id)
												.reduce((sum, i) => sum + i.sizeBytes, 0),
										)}
									</span>
								))}
						</span>
					) : null}
				</div>
				{kinds.length ? (
					<div className="mt16">
						<UsageBar
							segments={kinds}
							total={total}
							size="lg"
							format={formatBytes}
						/>
					</div>
				) : null}
			</Card>

			<div className="mt16">
				{isos.isError ? (
					<Banner
						kind="error"
						title="Could not load the library"
						action={
							<RetryButton
								loading={isos.isFetching}
								onClick={() => void isos.refetch()}
							/>
						}
					>
						{isos.error.message ||
							"The host did not answer. Try again in a moment."}
					</Banner>
				) : isos.isPending ? (
					<Card>
						<Skeleton kind="rows" lines={2} />
					</Card>
				) : images.length === 0 ? (
					<Card>
						<Empty
							icon="cd"
							title="The library is empty"
							text="Add an installer or a disk image to create machines from it."
							actions={
								<Button
									variant="primary"
									icon="upload"
									onClick={() => setAdding(true)}
								>
									Add image
								</Button>
							}
						/>
					</Card>
				) : (
					<div className="mch-lib">
						<ResponsiveTable
							columns={columns}
							rows={images}
							rowKey={imageKey}
							// Files on the NAS are removed on the NAS; a file that is still being copied is nobody's to remove.
							menu={(i) =>
								isNasPool(i.pool) || i.copying
									? []
									: [
											{
												label: "Delete…",
												icon: "trash",
												danger: true,
												onSelect: () => setDeleting(i),
											},
										]
							}
							quick={(i) =>
								!isWhole(i) ? null : isNasPool(i.pool) ? (
									i.kind === "disk-image" ? null : (
										<Button
											size="sm"
											icon="cd"
											title="Attach"
											disabled={i.unavailable}
											onClick={() => setAttaching(i)}
										>
											Attach
										</Button>
									)
								) : i.kind === "disk-image" ? (
									<Button size="sm" icon="plus" title="Create machine" asChild>
										<NavLink
											href={`/machines/new?source=import&image=${encodeURIComponent(i.name)}`}
										>
											<span>Create machine</span>
										</NavLink>
									</Button>
								) : (
									<>
										<Button
											size="sm"
											icon="cd"
											title="Attach"
											onClick={() => setAttaching(i)}
										>
											Attach
										</Button>
										<Button
											size="sm"
											icon="plus"
											title="Create machine"
											asChild
										>
											<NavLink
												href={`/machines/new?source=iso&image=${encodeURIComponent(i.name)}`}
											>
												<span>Create machine</span>
											</NavLink>
										</Button>
									</>
								)
							}
							lead={(i) => <Tile icon={KIND_ICON[i.kind]} />}
							title={(i) => <span className="mono">{i.name}</span>}
							sub={(i) =>
								`${boxName(i) ? `${boxName(i)} · ` : ""}${KIND_NAME[i.kind]} · ${formatBytes(i.sizeBytes)}${nasNote(i)}${copyNote(i)}`
							}
						/>
					</div>
				)}
			</div>

			{adding ? <AddImageDialog onClose={() => setAdding(false)} /> : null}
			{attaching ? (
				<AttachDialog image={attaching} onClose={() => setAttaching(null)} />
			) : null}
			{deleting ? (
				<DeleteImageDialog
					image={deleting}
					boxName={boxName(deleting)}
					onClose={() => setDeleting(null)}
				/>
			) : null}
		</>
	);
}
