import {
	type BackupItemView,
	type BrowseEntry,
	bindKey,
	type LeavingKind,
	MAX_SELECTION,
} from "@neo/shared";
import { createContext, useContext, useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Select } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { iconOf } from "@/features/files/entry-icon";
import { startDownload } from "@/features/files/useDownload";
import { formatShortDateTime } from "@/lib/format";
import {
	useBrowse,
	useDownloadLink,
	useItemConfig,
	usePoints,
} from "../queries";
import { useServerRemoved } from "../servers/queries";
import { useBackupBlocker } from "../shell/BackupsFrame";
import { formatBytes, formatDateTime, useZone } from "../shell/format";
import { LoadError } from "../shell/parts";
import {
	type BindNames,
	browsablePoints,
	canBrowse,
	countWords,
	crumbsOf,
	DUMPS_ROOT,
	foldersOf,
	leavingKindOf,
	nameOf,
	parentOf,
	pickBlocker,
	readOnlyNote,
	restoreBlocker,
	rootOf,
} from "./browse-model";

/** The Browse tab of an item page: look into one backup (a folder tree and the files of a folder), download, or restore a few files. */
export const available = true;

export { canBrowse };

type Picked = { path: string; type: BrowseEntry["type"] };

/** The host folders of a stack's bind mounts by their key in a backup: the tree and the lists name them by it. */
const BindNamesContext = createContext<BindNames>({});

/** One folder of the tree; it asks for its listing once it is open and shows the folders in it. */
function TreeNode({
	itemId,
	pointId,
	kind,
	path,
	label,
	depth,
	current,
	open,
	onGo,
	onToggle,
}: {
	itemId: string;
	pointId: string;
	kind: LeavingKind;
	path: string;
	label: string;
	depth: number;
	current: string;
	open: ReadonlySet<string>;
	onGo: (path: string) => void;
	onToggle: (path: string) => void;
}) {
	// the way to the folder being looked at stays open; the others are opened and closed by hand
	const isOpen =
		depth === 0 || open.has(path) || current.startsWith(`${path}/`);
	const binds = useContext(BindNamesContext);
	const listing = useBrowse(itemId, pointId, path, isOpen);
	const folders = isOpen ? foldersOf(listing.data?.entries ?? []) : [];
	const known = listing.data !== undefined;
	return (
		<>
			<div
				className={`bk-tn${current === path ? " on" : ""}`}
				style={{ "--d": depth } as React.CSSProperties}
			>
				{depth > 0 && (!known || folders.length > 0) ? (
					<button
						type="button"
						className="bk-tt"
						aria-label={`${isOpen ? "Close" : "Open"} ${label}`}
						aria-expanded={isOpen}
						onClick={() => onToggle(path)}
					>
						<Icon name={isOpen ? "chevron-down" : "chevron-right"} size="xs" />
					</button>
				) : (
					<span className="bk-tt" aria-hidden="true" />
				)}
				<button
					type="button"
					className="bk-tg"
					aria-current={current === path ? "true" : undefined}
					onClick={() => onGo(path)}
				>
					<Icon name="folder" size="sm" />
					<span>{label}</span>
				</button>
			</div>
			{folders.map((entry) => (
				<TreeNode
					key={entry.path}
					itemId={itemId}
					pointId={pointId}
					kind={kind}
					path={entry.path}
					label={nameOf(kind, entry.path, entry.name, binds)}
					depth={depth + 1}
					current={current}
					open={open}
					onGo={onGo}
					onToggle={onToggle}
				/>
			))}
		</>
	);
}

function Browser({
	item,
	kind,
	pointId,
	onRestore,
}: {
	item: BackupItemView;
	kind: LeavingKind;
	pointId: string | undefined;
	onRestore: (pointId: string, paths: string[]) => void;
}) {
	const zone = useZone();
	const toast = useToast();
	const blocker = useBackupBlocker();
	const points = usePoints(item.id);
	const link = useDownloadLink();
	const serverGone = useServerRemoved(item);
	const root = rootOf(kind);
	const [picked, setPicked] = useState<string | null>(pointId ?? null);
	const [path, setPath] = useState(root);
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const [sel, setSel] = useState<Picked[]>([]);
	const list = browsablePoints(points.data ?? []);
	// pinned as soon as the list is in: what is picked in one backup is never carried over to a newer one by itself
	const newest = list[0]?.pointId;
	if (picked === null && newest) setPicked(newest);
	const point = list.find((p) => p.pointId === (picked ?? newest));
	const choose = (event: { target: { value: string } }) => {
		setPicked(event.target.value);
		setPath(root);
		setSel([]);
	};
	const choices = list.map((p) => ({
		value: p.pointId,
		label: `${formatDateTime(p.at, zone)}${p.bytes ? ` · ${formatBytes(p.bytes)}` : ""}${p.note ? ` · ${p.note}` : ""}`,
	}));
	const listing = useBrowse(item.id, point?.pointId ?? null, path, !blocker);
	const config = useItemConfig(item.id);
	const binds = useMemo<BindNames>(() => {
		const out: Record<string, string> = {};
		if (config.data?.kind === "stack")
			for (const b of config.data.bindMounts) out[bindKey(b.source)] = b.source;
		// unnamed volumes as the chosen backup says them, not as the app has them now
		for (const v of point?.unnamed ?? []) out[v.name] = v.label;
		return out;
	}, [config.data, point]);

	if (points.isError)
		return (
			<LoadError
				title="Could not load the backups"
				error={points.error}
				loading={points.isFetching}
				onRetry={() => void points.refetch()}
			/>
		);
	if (!points.data) return <Skeleton kind="rows" lines={3} />;
	if (!point)
		return (
			<Card>
				{list.length === 0 ? (
					<Empty
						icon="folder"
						title="Nothing to browse yet"
						text="A backup has to exist before you can look into it."
					/>
				) : (
					<div className="stack-12">
						<Banner
							kind="warn"
							title="The backup you were looking at is not there any more"
						>
							Choose another one. neod takes none by itself.
						</Banner>
						<Select
							aria-label="Backup"
							data-testid="bk-browse-point"
							value=""
							onChange={choose}
							options={[{ value: "", label: "Choose a backup…" }, ...choices]}
						/>
					</div>
				)}
			</Card>
		);

	const chosen = (p: string) => sel.some((s) => s.path === p);
	const toggle = (entry: BrowseEntry) =>
		setSel((all) =>
			all.some((s) => s.path === entry.path)
				? all.filter((s) => s.path !== entry.path)
				: [...all, { path: entry.path, type: entry.type }],
		);
	const go = (next: string) => {
		setPath(next);
		setOpen((all) => new Set(all).add(next));
	};
	const toggleOpen = (next: string) =>
		setOpen((all) => {
			const out = new Set(all);
			if (out.has(next)) out.delete(next);
			else out.add(next);
			return out;
		});
	const paths = sel.map((s) => s.path);
	const asZip = sel.length > 1 || sel.some((s) => s.type === "dir");
	const full = sel.length >= MAX_SELECTION;
	const entries = listing.data?.entries ?? [];
	const crumbs = crumbsOf(kind, item.name, path, binds);
	// nothing can be sent back to a server that was removed; its files can still be downloaded
	const restoreStop =
		kind === "server" && serverGone
			? "This server was removed, so files cannot be restored to it. They can still be downloaded"
			: restoreBlocker(kind, paths);

	const download = async () => {
		try {
			const made = await link.mutateAsync({
				id: item.id,
				pointId: point.pointId,
				paths,
			});
			startDownload(made.url);
			toast(
				asZip ? "The zip is being prepared…" : "The download is starting…",
				{ kind: "info" },
			);
		} catch (cause) {
			toast.error("Could not start the download", cause);
		}
	};

	return (
		<BindNamesContext.Provider value={binds}>
			<div className="bk-br" data-testid="bk-browse">
				<div className="bk-br-top">
					<div className="bk-snap">
						<label className="l" htmlFor="bk-browse-point">
							Backup
						</label>
						<Select
							id="bk-browse-point"
							data-testid="bk-browse-point"
							value={point.pointId}
							onChange={choose}
							options={choices}
						/>
					</div>
					<span className="bk-help bk-br-note">{readOnlyNote(kind)}</span>
				</div>
				{blocker ? (
					<Banner kind="warn" title="The backups cannot be read now">
						{blocker}
					</Banner>
				) : null}
				<div className="bk-br-main">
					<aside className="bk-tree" aria-label="Folders">
						<TreeNode
							itemId={item.id}
							pointId={point.pointId}
							kind={kind}
							path={root}
							label={item.name}
							depth={0}
							current={path}
							open={open}
							onGo={go}
							onToggle={toggleOpen}
						/>
						{(kind === "stack" || kind === "server") &&
						(point.dumps?.length ?? 0) > 0 ? (
							<TreeNode
								itemId={item.id}
								pointId={point.pointId}
								kind={kind}
								path={DUMPS_ROOT}
								label="Database dumps"
								depth={0}
								current={path}
								open={open}
								onGo={go}
								onToggle={toggleOpen}
							/>
						) : null}
					</aside>
					<div className="bk-fl">
						<nav className="bk-crumbs" aria-label="Path">
							{crumbs.map((crumb, i) => (
								<span key={crumb.path} className="bk-crumb">
									{i > 0 ? <Icon name="chevron-right" size="xs" /> : null}
									<button
										type="button"
										aria-current={
											i === crumbs.length - 1 ? "location" : undefined
										}
										onClick={() => go(crumb.path)}
									>
										{i === 0 ? <Icon name="folder" size="sm" /> : null}
										{crumb.label}
									</button>
								</span>
							))}
						</nav>
						<div className="bk-fl-h" aria-hidden="true">
							<span />
							<span>Name</span>
							<span>Size</span>
							<span>Modified</span>
						</div>
						<ul className="bk-fl-b" data-testid="bk-files">
							{path !== root ? (
								<li className="bk-f is-up">
									<span />
									<button
										type="button"
										className="bk-fn"
										onClick={() => go(parentOf(root, path))}
									>
										<Icon name="folder" />
										<span>Up one folder</span>
									</button>
									<span />
									<span className="bk-fm" />
								</li>
							) : null}
							{listing.isError ? (
								<li className="bk-f-err">
									<LoadError
										title="Could not read this folder"
										error={listing.error}
										loading={listing.isFetching}
										onRetry={() => void listing.refetch()}
									/>
								</li>
							) : !listing.data ? (
								listing.isFetching ? (
									<li className="bk-f-empty">Reading the folder…</li>
								) : null
							) : entries.length === 0 ? (
								<li className="bk-f-empty">This folder is empty.</li>
							) : (
								entries.map((entry) => {
									const why = pickBlocker(kind, entry);
									const label = nameOf(kind, entry.path, entry.name, binds);
									const stop =
										why ??
										(full && !chosen(entry.path)
											? `At most ${MAX_SELECTION} items at a time`
											: null);
									return (
										<li
											key={entry.path}
											className={`bk-f${entry.type === "dir" ? " is-d" : ""}`}
											data-path={entry.path}
										>
											<label
												className="bk-fck"
												{...(stop ? { title: stop } : {})}
											>
												<input
													type="checkbox"
													className="bk-fcb"
													aria-label={`Select ${label}`}
													checked={chosen(entry.path)}
													disabled={stop !== null && !chosen(entry.path)}
													onChange={() => toggle(entry)}
												/>
											</label>
											{entry.type === "dir" ? (
												<button
													type="button"
													className="bk-fn"
													onClick={() => go(entry.path)}
												>
													<Icon name="folder" />
													<span>{label}</span>
												</button>
											) : (
												<span className="bk-fn is-file">
													<Icon name={iconOf(entry)} />
													<span>{label}</span>
													{entry.type === "symlink" &&
													entry.target !== undefined ? (
														<span
															className="bk-help"
															data-testid="bk-link-target"
														>
															{" "}
															→ {entry.target}
														</span>
													) : null}
												</span>
											)}
											<span className="bk-fs">
												{entry.type === "file" ? formatBytes(entry.size) : "—"}
											</span>
											<span className="bk-fm">
												{entry.mtime
													? formatShortDateTime(entry.mtime, zone)
													: ""}
											</span>
										</li>
									);
								})
							)}
						</ul>
						{listing.data?.truncated ? (
							<p className="bk-help bk-f-note">
								Only the first {entries.length.toLocaleString()} entries of this
								folder are listed.
							</p>
						) : null}
						<div className="bk-fbar">
							<span className="bk-fcount" data-testid="bk-count">
								{sel.length > 0
									? `${countWords(sel.length)}${asZip ? " · downloads as a zip" : ""}`
									: "Select files or folders"}
							</span>
							<span className="grow" />
							<Button
								size="sm"
								icon="download"
								data-testid="bk-download"
								disabled={sel.length === 0}
								loading={link.isPending}
								onClick={() => void download()}
							>
								Download
							</Button>
							<Button
								size="sm"
								variant="primary"
								icon="undo"
								data-testid="bk-restore-selection"
								disabled={sel.length === 0 || restoreStop !== null}
								{...(blocker || restoreStop
									? { disabledReason: blocker ?? (restoreStop as string) }
									: {})}
								onClick={() => onRestore(point.pointId, paths)}
							>
								Restore selection…
							</Button>
						</div>
					</div>
				</div>
			</div>
		</BindNamesContext.Provider>
	);
}

export function BrowseTab({
	item,
	pointId,
	onRestore,
}: {
	item: BackupItemView;
	pointId?: string;
	onRestore: (pointId: string, paths: string[]) => void;
}) {
	const kind = leavingKindOf(item.kind);
	if (!kind) return null;
	return (
		<Browser
			key={pointId ?? ""}
			item={item}
			kind={kind}
			pointId={pointId}
			onRestore={onRestore}
		/>
	);
}
