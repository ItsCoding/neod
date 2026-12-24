import {
	isHtmlName,
	NETWORK_TEXT,
	previewKindOf,
	VOLUME_IMAGE_MISSING,
	type VolumeFileEntry,
	type VolumeGroup,
	type VolumePlace,
	type VolumeTextResult,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Kebab } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { formatVolumeSize } from "@/features/docker/format";
import { volumePlacesKey } from "@/features/docker/queries";
import { errorText } from "@/features/settings/format";
import { formatBytes, formatDateTime } from "@/lib/format";
import { useHostInfo } from "@/lib/host";
import { iconOf } from "../entry-icon";
import { FilePreview, type LinkedFiles } from "../FilePreview";
import { FolderState } from "../parts/FolderState";
import { PlaceBanner } from "../parts/PlaceBanner";
import { baseName, parentOf, sortEntries } from "../paths";
import { isIOS, openInTab, reserveTab } from "../preview";
import { SortHead, useSort, VolumeFrame } from "./frame";
import { currentVolumePlaces, useVolumeSizes } from "./queries";
import { VolumeCopy } from "./VolumeCopy";
import {
	joinPath,
	ListingNotes,
	useVolumeDownload,
	useVolumeListing,
	volumeLink,
	volumeText,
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
		what: "download" | "copy";
		name: string;
		path: string;
		writer: string | undefined;
	} | null>(null);
	/** The file whose download or copy waits for the list of who uses the volume. */
	const [checking, setChecking] = useState<string | null>(null);
	const working = checking ?? busy;
	const toast = useToast();
	/** The file that is being read to be opened, and the call that reads it. */
	const [opening, setOpening] = useState<string | null>(null);
	const opener = useRef<AbortController | null>(null);
	/** The file in the preview dialog, and its text where the click has read it already. */
	const [shown, setShown] = useState<string | null>(null);
	const held = useRef<{ path: string; text: VolumeTextResult } | null>(null);
	/** The file "Copy to…" is open about. */
	const [copying, setCopying] = useState<{
		name: string;
		path: string;
	} | null>(null);
	const source = useMemo<LinkedFiles>(
		() => ({
			key: (...parts) => ["volume-preview", place.name, ...parts],
			text: (file, signal) =>
				held.current?.path === file
					? Promise.resolve(held.current.text)
					: volumeText(place.name, file, signal),
			link: (file, signal) => volumeLink(place.name, file, signal),
		}),
		[place.name],
	);
	/** A dialog that closes gives the focus back to the row it was about; the dialog itself would drop it. */
	const rows = useRef<HTMLDivElement>(null);
	const about = useRef("");
	const inDialog = shown !== null || asking !== null || copying !== null;
	const wasInDialog = useRef(false);
	useEffect(() => {
		const closed = wasInDialog.current && !inDialog;
		wasInDialog.current = inDialog;
		if (!closed) return;
		// a step later: a window keeps what is under its dialog out of reach until it has heard that the dialog is gone
		const later = setTimeout(() =>
			[...(rows.current?.querySelectorAll("button") ?? [])]
				.find((button) => button.title === about.current)
				?.focus(),
		);
		return () => clearTimeout(later);
	}, [inDialog]);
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
	// a copy also writes into a folder of this server: Files "full"
	const canCopy = !viewOnly && (access?.levels?.files ?? "full") === "full";
	const allowed = canCopy
		? "Look, download and copy only."
		: "Look and download only.";
	const note =
		viewOnly && access?.network
			? `From ${NETWORK_TEXT[access.network]} you can see the names here, not open or download files.`
			: place.database
				? `A database is writing here. ${allowed}`
				: allowed;

	/** Downloads or copies a file, after a question where a database may be writing to it. */
	const take = async (what: "download" | "copy", name: string) => {
		if (working !== null) return;
		const file = joinPath(path, name);
		about.current = name;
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
		if (writer || !read) setAsking({ what, name, path: file, writer });
		else go[what](name, file);
	};
	const go = {
		download: (_name: string, file: string) => void download(file),
		copy: (name: string, file: string) => setCopying({ name, path: file }),
	};
	const fetchFile = (name: string) => take("download", name);

	/** Ends the read that a click began: its container stops. */
	const stopOpening = () => {
		opener.current?.abort();
		opener.current = null;
		setOpening(null);
	};
	// another folder: what was being opened or shown belongs to the one that was left
	// biome-ignore lint/correctness/useExhaustiveDependencies: once for each folder
	useEffect(() => {
		stopOpening();
		setShown(null);
		// a copy of the folder that was left is called off with its dialog
		setCopying(null);
	}, [path]);
	useEffect(() => () => opener.current?.abort(), []);

	/** A file without a kind of its own: the server says whether it is text. What is not is downloaded. */
	const openOther = async (name: string, file: string) => {
		const call = new AbortController();
		opener.current = call;
		setOpening(file);
		try {
			const text = await volumeText(place.name, file, call.signal);
			if (call.signal.aborted) return;
			setOpening(null);
			if (text.kind === "text") {
				held.current = { path: file, text };
				setShown(file);
			} else void fetchFile(name);
		} catch (cause) {
			if (call.signal.aborted) return;
			setOpening(null);
			toast.error("Could not open that", cause);
			// gone or changed: the list says how things are now
			void listing.refetch();
		}
	};
	/** A PDF goes to a tab of its own, which is taken at the click and given its address when there is one. */
	const openPdf = async (file: string) => {
		const tab = reserveTab();
		const call = new AbortController();
		opener.current = call;
		call.signal.addEventListener("abort", () => tab?.close());
		setOpening(file);
		try {
			const href = await volumeLink(place.name, file, call.signal);
			if (call.signal.aborted) return;
			// the tab has its file now: a later click must not close it
			opener.current = null;
			setOpening(null);
			if (tab) tab.location.replace(href);
			else openInTab(href);
		} catch (cause) {
			tab?.close();
			if (call.signal.aborted) return;
			setOpening(null);
			toast.error("Could not open that", cause);
			void listing.refetch();
		}
	};
	const openFile = ({ name }: VolumeFileEntry) => {
		const file = joinPath(path, name);
		if (opening === file) return;
		about.current = name;
		stopOpening();
		// a page of HTML is only ever downloaded
		if (isHtmlName(name)) return void fetchFile(name);
		const kind = previewKindOf(name);
		if (kind === null) void openOther(name, file);
		// Safari on iOS shows only the first page of a PDF in a tab, so it is downloaded there.
		else if (kind !== "pdf") setShown(file);
		else if (isIOS(navigator.userAgent, navigator.maxTouchPoints))
			void fetchFile(name);
		else void openPdf(file);
	};
	const act = (entry: VolumeFileEntry) => {
		if (entry.type === "dir") onOpen(joinPath(path, entry.name));
		else if (entry.type === "file" && !viewOnly) openFile(entry);
	};
	const closePreview = () => {
		held.current = null;
		setShown(null);
	};
	// The menu of a row is drawn outside the table and its clicks still come here: only what is in the row counts, and not
	// its menu's button.
	const onRow = (event: MouseEvent<HTMLElement>, entry: VolumeFileEntry) => {
		const target = event.target as Element;
		if (event.currentTarget.contains(target) && !target.closest(".c-act"))
			act(entry);
	};

	const entries = sortEntries(listing.data?.entries ?? [], sort.key, sort.dir);
	/** What Previous and Next go through, in the order shown: the pictures, players and Markdown of the folder. */
	const siblings = entries
		.filter((entry) => {
			const kind = previewKindOf(entry.name);
			return entry.type === "file" && kind !== null && kind !== "pdf";
		})
		.map((entry) => joinPath(path, entry.name));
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
			<div className="fb-scroll" ref={rows}>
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
							const file = joinPath(path, entry.name);
							const fetching = working === file || opening === file;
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
													...(canCopy
														? [
																{
																	label: "Copy to…",
																	icon: "copy" as const,
																	disabled: working !== null,
																	onSelect: () => void take("copy", entry.name),
																},
															]
														: []),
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
			{shown !== null ? (
				<FilePreview
					path={shown}
					// a text opened by a click stands alone: the others of the folder are not read to find the next one
					siblings={siblings.includes(shown) ? siblings : []}
					api={source}
					readOnly
					onNavigate={setShown}
					onDownload={(file) => void fetchFile(baseName(file))}
					onClose={closePreview}
				/>
			) : null}
			{copying !== null ? (
				<VolumeCopy
					volume={place.name}
					path={copying.path}
					name={copying.name}
					onClose={() => setCopying(null)}
				/>
			) : null}
			{asking !== null ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setAsking(null)}
					title={`${asking.what === "copy" ? "Copy" : "Download"} “${asking.name}”?`}
					subtitle={`${place.label}${asking.path}`}
					icon={asking.what}
					footer={
						<>
							<Button onClick={() => setAsking(null)}>Cancel</Button>
							<Button
								variant="primary"
								onClick={() => {
									go[asking.what](asking.name, asking.path);
									setAsking(null);
								}}
							>
								{asking.what === "copy" ? "Copy anyway" : "Download anyway"}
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
