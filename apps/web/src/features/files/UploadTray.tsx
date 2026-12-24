import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { AUTO_CLEAR_MS, progressText, uploadStats } from "./upload-rate";
import type { FolderUploadItem, FolderUploads } from "./useFolderUploads";
import type { UploadItem, Uploads } from "./useUploads";

/** A row the saved server's refusal held back; the reason and "Try again" are said once for all of them. */
const NOT_UPLOADED = "Not uploaded";

const LABEL: Record<UploadItem["state"], string> = {
	queued: "Waiting",
	checking: "Checking",
	uploading: "Uploading",
	done: "Uploaded",
	error: "Failed",
	exists: "Already exists",
	cancelled: "Cancelled",
};

function Row({ item, uploads }: { item: UploadItem; uploads: Uploads }) {
	const busy =
		item.state === "uploading" ||
		item.state === "checking" ||
		item.state === "queued";
	return (
		<li className={`fb-up is-${item.state}`}>
			<div className="fb-up-h">
				<Icon
					name={
						item.state === "done"
							? "check-circle"
							: item.state === "error"
								? "alert-circle"
								: "upload"
					}
					size="sm"
				/>
				<span
					className="fb-up-n"
					title={`${item.dir === "/" ? "" : item.dir}/${item.name}`}
				>
					{item.name}
				</span>
				<span className="fb-up-s">
					{item.state === "uploading"
						? progressText(
								item.loaded,
								item.file.size,
								uploadStats(
									item.loaded,
									item.file.size,
									item.startedAt,
									Date.now(),
								),
							)
						: item.stopped
							? NOT_UPLOADED
							: LABEL[item.state]}
				</span>
				{item.state === "exists" ? (
					<>
						<Button
							size="sm"
							variant="danger"
							onClick={() => uploads.replace(item.id)}
						>
							Replace
						</Button>
						<Button size="sm" onClick={() => uploads.skip(item.id)}>
							Skip
						</Button>
					</>
				) : null}
				{item.state === "error" && !item.stopped ? (
					<Button size="sm" onClick={() => uploads.retry(item.id)}>
						Try again
					</Button>
				) : null}
				{busy ? (
					<Button
						size="sm"
						variant="ghost"
						iconOnly
						icon="x"
						aria-label={`Cancel upload of ${item.name}`}
						onClick={() => uploads.cancel(item.id)}
					/>
				) : (
					<Button
						size="sm"
						variant="ghost"
						iconOnly
						icon="x"
						aria-label={`Dismiss ${item.name}`}
						onClick={() => uploads.dismiss(item.id)}
					/>
				)}
			</div>
			{item.state === "uploading" ? (
				<Progress
					thin
					value={item.loaded}
					max={Math.max(1, item.file.size)}
					ariaLabel={`Upload of ${item.name}`}
				/>
			) : null}
			{item.state === "error" && item.error && !item.stopped ? (
				<p className="fb-up-e">{item.error}</p>
			) : null}
		</li>
	);
}

const FOLDER_LABEL: Record<FolderUploadItem["state"], string> = {
	queued: "Waiting",
	checking: "Looking at what is there",
	exists: "Some files exist",
	uploading: "Uploading",
	done: "Uploaded",
	error: "Failed",
	cancelled: "Cancelled",
};

const plural = (n: number, one: string, many: string) =>
	`${n.toLocaleString()} ${n === 1 ? one : many}`;

function FolderRow({
	item,
	folders,
}: {
	item: FolderUploadItem;
	folders: FolderUploads;
}) {
	const busy =
		item.state === "queued" ||
		item.state === "checking" ||
		item.state === "uploading" ||
		item.state === "exists";
	return (
		<li className={`fb-up is-${item.state}`}>
			<div className="fb-up-h">
				<Icon
					name={
						item.state === "done"
							? "check-circle"
							: item.state === "error"
								? "alert-circle"
								: "folder"
					}
					size="sm"
				/>
				<span
					className="fb-up-n"
					title={`${item.dir === "/" ? "" : item.dir}/${item.name}`}
				>
					{item.name}
				</span>
				<span className="fb-up-s">
					{item.state === "uploading"
						? `${plural(item.doneFiles, "file", "files")} of ${item.files.toLocaleString()}, ${progressText(item.loaded, item.bytes, uploadStats(item.loaded, item.bytes, item.startedAt, Date.now()))}`
						: item.state === "done"
							? `${plural(item.files, "file", "files")}${item.skipped > 0 ? `, ${item.skipped} left alone` : ""}`
							: item.stopped
								? NOT_UPLOADED
								: FOLDER_LABEL[item.state]}
				</span>
				{busy ? (
					<Button
						size="sm"
						variant="ghost"
						iconOnly
						icon="x"
						aria-label={`Cancel upload of the folder ${item.name}`}
						onClick={() => folders.cancel(item.id)}
					/>
				) : (
					<Button
						size="sm"
						variant="ghost"
						iconOnly
						icon="x"
						aria-label={`Dismiss ${item.name}`}
						onClick={() => folders.dismiss(item.id)}
					/>
				)}
			</div>
			{item.state === "exists" ? (
				<div className="fb-up-ask">
					<span>
						{plural(
							item.conflicts,
							"file already exists",
							"files already exist",
						)}{" "}
						in {item.name}.
					</span>
					<Button
						size="sm"
						variant="danger"
						onClick={() => folders.decide(item.id, true)}
					>
						Replace all
					</Button>
					<Button size="sm" onClick={() => folders.decide(item.id, false)}>
						Skip existing
					</Button>
				</div>
			) : null}
			{item.state === "uploading" ? (
				<Progress
					thin
					value={item.loaded}
					max={Math.max(1, item.bytes)}
					ariaLabel={`Upload of the folder ${item.name}`}
				/>
			) : null}
			{item.state === "error" ? (
				<>
					{item.stopped ? null : <p className="fb-up-e">{item.error}</p>}
					{item.removable ? (
						<div className="fb-up-ask">
							<span>
								{plural(item.removable, "item was", "items were")} made before
								it stopped.
							</span>
							<Button size="sm" onClick={() => void folders.undo(item.id)}>
								Remove what was uploaded
							</Button>
						</div>
					) : null}
				</>
			) : null}
			{item.state === "cancelled" && item.note ? (
				<p className="fb-up-n2">{item.note}</p>
			) : null}
		</li>
	);
}

/** One line for the bar of a compact frame: what the uploads are doing, in the order a person needs to act on them. */
export function traySummary(
	files: readonly UploadItem[],
	folders: readonly FolderUploadItem[],
): string {
	const count = (...states: string[]) =>
		files.filter((i) => states.includes(i.state)).length +
		folders.filter((i) => states.includes(i.state)).length;
	const parts: string[] = [];
	if (count("uploading")) parts.push(`${count("uploading")} uploading`);
	if (count("exists")) parts.push(`${count("exists")} already exist`);
	if (count("error")) parts.push(`${count("error")} failed`);
	if (count("done")) parts.push(`${count("done")} uploaded`);
	if (parts.length === 0 && count("queued", "checking"))
		parts.push(`${count("queued", "checking")} waiting`);
	return parts.join(", ") || "Nothing running";
}

/** A finished upload leaves the tray by itself after `AUTO_CLEAR_MS`; a failed one and one that asks something stay. */
function useAutoClear(uploads: Uploads, folders: FolderUploads | undefined) {
	const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
	const latest = useRef({ uploads, folders });
	latest.current = { uploads, folders };
	const over = (state: string) => state === "done" || state === "cancelled";
	const ids = [
		...uploads.items.filter((i) => over(i.state)).map((i) => `f${i.id}`),
		...(folders?.items ?? [])
			.filter((i) => over(i.state))
			.map((i) => `d${i.id}`),
	].join(",");
	useEffect(() => {
		for (const key of ids === "" ? [] : ids.split(",")) {
			if (timers.current.has(key)) continue;
			timers.current.set(
				key,
				setTimeout(() => {
					timers.current.delete(key);
					const id = Number(key.slice(1));
					if (key.startsWith("f")) latest.current.uploads.dismiss(id);
					else latest.current.folders?.dismiss(id);
				}, AUTO_CLEAR_MS),
			);
		}
	}, [ids]);
	useEffect(() => {
		const all = timers.current;
		return () => {
			for (const timer of all.values()) clearTimeout(timer);
			all.clear();
		};
	}, []);
}

/**
 * The uploads of this view, files and folders: progress, "Replace or skip", errors. Nothing when there are none. On a wide
 * frame the list is the foot of the window; on a compact frame (a narrow window, the phone) it is a bar with a summary that
 * opens the "Uploads" sheet.
 */
export function UploadTray({
	uploads,
	folders,
	compact = false,
	paneLabel,
}: {
	uploads: Uploads;
	folders?: FolderUploads;
	compact?: boolean;
	/** In a split window two trays share the foot of the window: which pane this one is for. */
	paneLabel?: string;
}) {
	const [open, setOpen] = useState(false);
	const folderItems = folders?.items ?? [];
	useAutoClear(uploads, folders);
	if (uploads.items.length === 0 && folderItems.length === 0) return null;
	const stopped =
		uploads.items.find((i) => i.stopped) ?? folderItems.find((i) => i.stopped);
	const finished =
		uploads.items.some(
			(i) =>
				i.state === "done" || i.state === "cancelled" || i.state === "error",
		) ||
		folderItems.some(
			(i) =>
				i.state === "done" || i.state === "cancelled" || i.state === "error",
		);
	const list = (
		<section
			className="fb-tray"
			aria-label={paneLabel ? `Uploads, ${paneLabel}` : "Uploads"}
		>
			<div className="fb-tray-h">
				<b>{paneLabel ? `Uploads · ${paneLabel}` : "Uploads"}</b>
				{finished ? (
					<Button
						size="sm"
						variant="ghost"
						onClick={() => {
							uploads.clearFinished();
							folders?.clearFinished();
						}}
					>
						Clear finished
					</Button>
				) : null}
			</div>
			{stopped ? (
				<div className="fb-up-ask fb-up-stopped" role="alert">
					<span>{stopped.error}</span>
					<Button
						size="sm"
						onClick={() => {
							uploads.retryStopped();
							folders?.retryStopped();
						}}
					>
						Try again
					</Button>
				</div>
			) : null}
			<ul>
				{folders
					? folderItems.map((item) => (
							<FolderRow key={`d${item.id}`} item={item} folders={folders} />
						))
					: null}
				{uploads.items.map((item) => (
					<Row key={item.id} item={item} uploads={uploads} />
				))}
			</ul>
		</section>
	);
	if (!compact) return list;
	return (
		<>
			<button
				type="button"
				className="fb-tray-bar"
				onClick={() => setOpen(true)}
			>
				<Icon name="upload" size="sm" />
				<span className="fb-tray-bar-t">
					<b>Uploads</b> <i>{traySummary(uploads.items, folderItems)}</i>
				</span>
				<Icon name="chevron-down" size="sm" className="fb-tray-bar-c" />
			</button>
			<Dialog
				open={open}
				onOpenChange={setOpen}
				title="Uploads"
				footer={
					<Button variant="primary" onClick={() => setOpen(false)}>
						Done
					</Button>
				}
			>
				{list}
			</Dialog>
		</>
	);
}
