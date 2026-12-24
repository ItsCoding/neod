import {
	NETWORK_TEXT,
	VOLUME_IMAGE_MISSING,
	type VolumeFileEntry,
	type VolumeGroup,
	type VolumePlace,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Kebab } from "@/components/ui/menu";
import { useAccess } from "@/features/access/useAccess";
import { formatVolumeSize } from "@/features/docker/format";
import { volumePlacesKey } from "@/features/docker/queries";
import { errorText } from "@/features/settings/format";
import { formatBytes, formatDateTime } from "@/lib/format";
import { useHostInfo } from "@/lib/host";
import { iconOf } from "../entry-icon";
import { FolderState } from "../parts/FolderState";
import { PlaceBanner } from "../parts/PlaceBanner";
import { parentOf, sortEntries } from "../paths";
import { SortHead, useSort, VolumeFrame } from "./frame";
import { currentVolumePlaces, useVolumeSizes } from "./queries";
import {
	joinPath,
	ListingNotes,
	useVolumeDownload,
	useVolumeListing,
} from "./VolumeFolder";
import { OwnerButton } from "./VolumeGroupView";

const IMAGE_MISSING: readonly string[] = Object.values(VOLUME_IMAGE_MISSING);

/** One folder of a volume, to look at and to download from. */
export function VolumeView({
	place,
	group,
	path,
	onOpen,
	onGroup,
	onVolumes,
	onBack,
}: {
	place: VolumePlace;
	group: VolumeGroup;
	path: string;
	onOpen: (path: string) => void;
	onGroup: () => void;
	onVolumes: () => void;
	onBack: () => void;
}) {
	const access = useAccess();
	// From a network where Docker is view only the names are shown and nothing is fetched.
	const viewOnly = access?.levels?.docker === "view";
	const timeZone = useHostInfo().data?.timeZone;
	const sizes = useVolumeSizes();
	const queryClient = useQueryClient();
	const listing = useVolumeListing(place.name, path);
	const { busy, download } = useVolumeDownload(place.name);
	const { sort, by } = useSort<"name" | "size" | "mtime">("name");
	/** The file a question is open about, and the database writing next to it where one is known. */
	const [asking, setAsking] = useState<{
		name: string;
		path: string;
		writer: string | undefined;
	} | null>(null);
	/** The file whose download waits for the list of who uses the volume. */
	const [checking, setChecking] = useState<string | null>(null);
	const working = checking ?? busy;
	/** Who has left the volume while the list was read does not get the file on another page. */
	const here = useRef(true);
	useEffect(() => {
		here.current = true;
		return () => {
			here.current = false;
		};
	}, []);

	const readPlaces = () =>
		void queryClient.invalidateQueries({ queryKey: volumePlacesKey });
	// gone with its volume: the list of volumes says so, where it was not only this folder
	const { error, errorUpdatedAt } = listing;
	// biome-ignore lint/correctness/useExhaustiveDependencies: once for each failure
	useEffect(() => {
		if (error) readPlaces();
	}, [errorUpdatedAt]);

	const size = sizes.get(place.name) ?? null;
	const users = [...new Set(place.usedBy.map((u) => u.container))];
	const line = [
		"Docker volume",
		...(size === null ? [] : [formatVolumeSize(size)]),
		users.length ? `used by ${users.join(", ")}` : "no container uses it",
	].join(" · ");
	const note =
		viewOnly && access?.network
			? `From ${NETWORK_TEXT[access.network]} you can see the names here, not open or download files.`
			: place.database
				? "A database is writing here. Look and download only."
				: "Look and download only.";

	const fetchFile = async (name: string) => {
		if (working !== null) return;
		const file = joinPath(path, name);
		// the question goes by who writes now, not by the list the page was opened with
		setChecking(file);
		const read = await currentVolumePlaces(queryClient);
		if (!here.current) return;
		setChecking(null);
		const known =
			read ?? queryClient.getQueryData<VolumePlace[]>(volumePlacesKey);
		const now = known?.find((p) => p.name === place.name) ?? place;
		const writer = now.usedBy.find((u) => u.database)?.container;
		// where the list could not be read, "no database" is only what was true before: ask then as well
		if (writer || !read) setAsking({ name, path: file, writer });
		else void download(file);
	};
	const act = (entry: VolumeFileEntry) => {
		if (entry.type === "dir") onOpen(joinPath(path, entry.name));
		else if (entry.type === "file" && !viewOnly) void fetchFile(entry.name);
	};
	// The menu of a row is drawn outside the table and its clicks still come here: only what is in the row counts, and not
	// its menu's button.
	const onRow = (event: MouseEvent<HTMLElement>, entry: VolumeFileEntry) => {
		const target = event.target as Element;
		if (event.currentTarget.contains(target) && !target.closest(".c-act"))
			act(entry);
	};

	const entries = sortEntries(listing.data?.entries ?? [], sort.key, sort.dir);
	const body = () => {
		if (listing.isPending) return <FolderState state="loading" />;
		if (listing.isError) {
			const missing = IMAGE_MISSING.includes(errorText(listing.error));
			return (
				<FolderState
					state="error"
					title={
						missing
							? "This volume cannot be looked into yet"
							: "This folder could not be read"
					}
					text={
						missing
							? "It needs the backup tool, which is not on this server. Run a backup once."
							: errorText(listing.error).replaceAll(place.name, place.label)
					}
					actions={
						<Button
							size="sm"
							icon="refresh"
							onClick={() => void listing.refetch()}
						>
							Try again
						</Button>
					}
				/>
			);
		}
		if (entries.length === 0)
			return (
				<FolderState
					state="empty"
					title={
						path === "/" ? "This volume is empty." : "This folder is empty."
					}
				/>
			);
		return (
			<div className="fb-scroll">
				<table className="fb-table">
					<thead>
						<tr>
							<SortHead
								column="name"
								label="Name"
								className="c-name"
								sort={sort}
								onSort={by}
							/>
							<SortHead
								column="size"
								label="Size"
								className="c-size"
								sort={sort}
								onSort={by}
							/>
							<SortHead
								column="mtime"
								label="Modified"
								className="c-time"
								sort={sort}
								onSort={by}
							/>
							<th className="c-act">
								<span className="sr-only">Actions</span>
							</th>
						</tr>
					</thead>
					<tbody>
						{entries.map((entry) => {
							const opens =
								entry.type === "dir" || (entry.type === "file" && !viewOnly);
							const fetching = working === joinPath(path, entry.name);
							return (
								<tr key={entry.name} onClick={(event) => onRow(event, entry)}>
									<td className="c-name">
										<div className="fb-cell">
											<Icon
												name={
													fetching
														? "loader"
														: entry.secret
															? "key"
															: iconOf({
																	type:
																		entry.type === "link"
																			? "symlink"
																			: entry.type,
																})
												}
												size="sm"
												spin={fetching}
											/>
											{opens ? (
												<button
													type="button"
													className="fg-open fb-name"
													title={entry.name}
													// not `disabled`: that would take the keyboard focus from it
													aria-disabled={fetching || undefined}
													aria-busy={fetching || undefined}
												>
													{entry.name}
												</button>
											) : (
												<span className="fb-name" title={entry.name}>
													{entry.name}
												</span>
											)}
											{entry.type === "link" ? (
												<Badge kind="outline" sq className="fb-badge">
													Link, not followed
												</Badge>
											) : null}
											{entry.type === "other" ? (
												<Badge kind="outline" sq className="fb-badge">
													Special file
												</Badge>
											) : null}
											{entry.secret ? (
												<Badge kind="warn" sq className="fb-badge">
													May hold a secret
												</Badge>
											) : null}
										</div>
									</td>
									<td className="c-size">
										{entry.type === "file" ? formatBytes(entry.size) : ""}
									</td>
									<td className="c-time">
										{formatDateTime(entry.mtime, timeZone)}
									</td>
									<td className="c-act">
										{entry.type === "file" && !viewOnly ? (
											<Kebab
												horizontal
												label={`Actions for ${entry.name}`}
												items={[
													{
														label: "Download",
														icon: "download",
														disabled: working !== null,
														onSelect: () => void fetchFile(entry.name),
													},
												]}
											/>
										) : null}
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</div>
		);
	};

	return (
		<VolumeFrame
			banner={
				<PlaceBanner
					label={place.label}
					mark={<Icon name="database" className="fb-remote-ico" />}
					name={place.label}
					line={line}
					note={note}
				>
					<OwnerButton kind={group.kind} name={group.name} />
					<Button size="sm" icon="arrow-left" onClick={onBack}>
						Back to your files
					</Button>
				</PlaceBanner>
			}
			crumbs={{
				path,
				root: "/",
				rootLabel: place.label,
				before: [
					{ label: "Volumes", onClick: onVolumes },
					{ label: group.name, onClick: onGroup },
				],
				onOpen,
			}}
			up={path === "/" ? onGroup : () => onOpen(parentOf(path))}
			onRefresh={() => {
				void listing.refetch();
				readPlaces();
			}}
			badge={
				<Badge kind="outline" sq className="fg-kind">
					App
				</Badge>
			}
		>
			{body()}
			{listing.data ? (
				<ListingNotes listing={listing.data} className="fg-hint" />
			) : null}
			{asking !== null ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setAsking(null)}
					title={`Download “${asking.name}”?`}
					subtitle={`${place.label}${asking.path}`}
					icon="download"
					footer={
						<>
							<Button onClick={() => setAsking(null)}>Cancel</Button>
							<Button
								variant="primary"
								onClick={() => {
									void download(asking.path);
									setAsking(null);
								}}
							>
								Download anyway
							</Button>
						</>
					}
				>
					<Banner kind="warn">
						{asking.writer
							? `${asking.writer} is running and writing to these files. A file copied now may be broken or out of date. To save a database, use the stack's backup.`
							: "neod could not check whether something is writing in this volume."}
					</Banner>
				</Dialog>
			) : null}
		</VolumeFrame>
	);
}
