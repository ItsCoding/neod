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
import { useIsoList } from "@/features/machines/queries";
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
						<b className="mono">{i.name}</b>
						<span>
							{KIND_NAME[i.kind]}
							{nasNote(i)}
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

			<Card title="Library" subtitle={`${images.length} images in neo-iso`}>
				<div className="row between wrap-f g12">
					<span className="row g8">
						<Icon name="cd" />
						<b className="mono">{formatBytes(total)}</b>
						<span className="dim">used by the library</span>
					</span>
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
							rowKey={(i) => `${i.pool}/${i.name}`}
							// Files on the NAS are removed on the NAS.
							menu={(i) =>
								isNasPool(i.pool)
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
								isNasPool(i.pool) ? (
									i.kind === "disk-image" ? null : (
										<Button
											size="sm"
											icon="cd"
											disabled={i.unavailable}
											onClick={() => setAttaching(i)}
										>
											Attach
										</Button>
									)
								) : i.kind === "disk-image" ? (
									<Button size="sm" icon="plus" asChild>
										<NavLink
											href={`/machines/new?source=import&image=${encodeURIComponent(i.name)}`}
										>
											Create machine
										</NavLink>
									</Button>
								) : (
									<>
										<Button size="sm" icon="cd" onClick={() => setAttaching(i)}>
											Attach
										</Button>
										<Button size="sm" icon="plus" asChild>
											<NavLink
												href={`/machines/new?source=iso&image=${encodeURIComponent(i.name)}`}
											>
												Create machine
											</NavLink>
										</Button>
									</>
								)
							}
							lead={(i) => <Tile icon={KIND_ICON[i.kind]} />}
							title={(i) => <span className="mono">{i.name}</span>}
							sub={(i) =>
								`${KIND_NAME[i.kind]} · ${formatBytes(i.sizeBytes)}${nasNote(i)}`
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
				<DeleteImageDialog image={deleting} onClose={() => setDeleting(null)} />
			) : null}
		</>
	);
}
