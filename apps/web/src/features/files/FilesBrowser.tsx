import { FILES, type FileEntry, previewKindOf } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import {
	type DragEvent,
	type FormEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Sheet } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input, Select } from "@/components/ui/fields";
import { Menu, type MenuItem } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { Tip } from "@/components/ui/tooltip";
import { SidebarHeading } from "@/features/native/AppSidebar";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { errorText } from "@/features/settings/format";
import { neoCode } from "@/lib/errors";
import { copyText } from "@/lib/hooks";
import { BulkBar } from "./BulkBar";
import {
	type BatchResult,
	copyName,
	FROZEN_MESSAGE,
	pinnedMessage,
	runBatch,
	sideOf,
	summarize,
} from "./bulk";
import { BulkDeleteDialog, FolderPickerDialog } from "./bulk-dialogs";
import { useFilesApi } from "./client";
import { DeleteDialog, DiscardDialog, NameDialog } from "./dialogs";
import {
	decideDrop,
	decodeMove,
	dragStarted,
	encodeMove,
	endDrag,
	MOVE_TYPE,
	startDrag,
} from "./drag";
import { ExtractDialog, isZip } from "./ExtractDialog";
import { FileEditor } from "./FileEditor";
import { type EntryAction, FileList, type RowDrag } from "./FileList";
import { FilePreview } from "./FilePreview";
import { FileTree } from "./FileTree";
import { planFromEntry, planFromPicked, planLimits } from "./folder-plan";
import { InfoDialog } from "./InfoDialog";
import {
	ancestorsOf,
	baseName,
	breadcrumbsOf,
	isFolder,
	isRegular,
	isWithin,
	joinPath,
	parentOf,
	previewUrl,
	resolveTyped,
	type SortKey,
	sortEntries,
} from "./paths";
import { PlacesNav, placeOf } from "./places";
import { isIOS, openInTab, previewSiblings } from "./preview";
import {
	type Checked,
	type ClickKeys,
	NOTHING,
	prune,
	range,
	selectAll,
	toggle,
} from "./selection";
import { useFilesTarget, WATCHING_MESSAGE } from "./target";
import { UploadTray } from "./UploadTray";
import { useArchiveDownload, useDownload } from "./useDownload";
import { useFolderUploads } from "./useFolderUploads";
import { useUploads } from "./useUploads";
import "./files.css";

export interface FilesBrowserProps {
	/** The folder to show first. When it is missing or gone, the login user's home folder is shown. */
	initialPath?: string;
	/**
	 * Move to a different `initialPath` when the host hands one down later (a Files window that is told to show another
	 * folder). Off by default: a terminal panel passes the shell's folder, which changes with every `cd`, and must not take
	 * the browser (or an unsaved editor) away from where the person is.
	 */
	followInitialPath?: boolean;
	/** Adds "Open in terminal" for folders. Without it the action is not offered. */
	onOpenInTerminal?: (path: string) => void;
	/** Adds "Share link" for files and folders (a public Drop link to a frozen copy). Without it the action is not offered. */
	onShareLink?: (path: string, entry: FileEntry) => void;
	/** The folder shown changed (for a host that wants to remember it). */
	onPathChange?: (path: string) => void;
	/**
	 * The file open in the editor, for a host that keeps it in its address (with `onFileChange`). When the host sets another
	 * one (or none) the editor follows, after the unsaved-changes question. A host without `onFileChange` leaves the editor
	 * to the person. A file given first opens in its own folder: pass that as `initialPath`.
	 */
	file?: string;
	/** The file in the editor changed: a path, or null when the editor closed. */
	onFileChange?: (file: string | null) => void;
	/**
	 * Where the places and the folder tree are drawn when the host has a sidebar column for them (a wide Files window): an
	 * element to draw into, or null while the column is not there yet (nothing is drawn meanwhile). Left out, they are drawn
	 * inside the browser (the Place switch in the bar, the tree beside the list).
	 */
	sidebarSlot?: HTMLElement | null;
	/** The editor has (or no longer has) unsaved changes. */
	onDirtyChange?: (dirty: boolean) => void;
	/** An upload is queued, checking, running or waiting for "Replace or Skip" (a window's close guard asks first). */
	onUploadingChange?: (uploading: boolean) => void;
	/**
	 * Which pane of a split window this is ("Left pane", "Right pane"): the pane names itself to a screen reader, shows the
	 * name, and keeps its rare actions in one "More" menu. Without it the browser is the whole window.
	 */
	paneLabel?: string;
	/** Where the upload tray is drawn instead of the foot of the pane: the foot of the window, shared by the panes of a split. */
	traySlot?: HTMLElement | null;
	/**
	 * Locks the browser to this folder (an absolute path). A path outside it opens the root instead, the breadcrumb and the
	 * tree start at it, and the places, Home and the folder picker of Move and Copy stay inside it. `initialPath` defaults to it.
	 */
	root?: string;
	/** The name the root has in the breadcrumb and the tree (the folder's own name by default). */
	rootLabel?: string;
	/** Nothing can be changed: no upload, new, rename, delete, move, paste or drop; files open read-only. Download stays. */
	readOnly?: boolean;
	/** Why it is read-only (shown above the list). */
	readOnlyNote?: string;
	/**
	 * A badge for a row, and per-file read-only: a file marked `readOnly` opens without Save (with `note` above it) and
	 * cannot be renamed, moved or deleted.
	 */
	decorate?: (path: string, entry: FileEntry) => Decoration | null;
	/** Shown above the list. */
	banner?: ReactNode;
	/** More buttons at the end of the toolbar (the Files window's Split toggle). */
	barExtra?: ReactNode;
	/** Something in the files changed (an upload, new, rename, move, delete, extract or save), or the person refreshed. */
	onChanged?: () => void;
	className?: string;
}

export interface Decoration {
	badge?: string;
	readOnly?: boolean;
	note?: ReactNode;
}

type Dialog =
	| { kind: "new"; type: "file" | "dir" }
	| { kind: "rename"; entry: FileEntry }
	| { kind: "delete"; entry: FileEntry }
	| { kind: "bulkDelete"; names: string[] }
	| { kind: "pick"; verb: "Move" | "Copy"; names: string[] }
	| { kind: "extract"; entry: FileEntry }
	| { kind: "info"; entry: FileEntry };

function useStoredBool(key: string, initial: boolean) {
	const [value, setValue] = useState(() => {
		try {
			const stored = localStorage.getItem(key);
			return stored === null ? initial : stored === "1";
		} catch {
			return initial;
		}
	});
	const set = useCallback(
		(next: boolean) => {
			setValue(next);
			try {
				localStorage.setItem(key, next ? "1" : "0");
			} catch {
				// Storage is off: the choice lasts until the page closes.
			}
		},
		[key],
	);
	return [value, set] as const;
}

interface CrumbDrag {
	over: string | null;
	setOver: (path: string | null) => void;
	canDrop: (path: string, event: DragEvent<HTMLButtonElement>) => boolean;
	onDrop: (path: string, event: DragEvent<HTMLButtonElement>) => void;
}

function Breadcrumbs({
	path,
	root,
	rootLabel,
	onOpen,
	drag,
}: {
	path: string;
	root?: string;
	rootLabel?: string;
	onOpen: (path: string) => void;
	drag?: CrumbDrag;
}) {
	const crumbs = breadcrumbsOf(path, root, rootLabel);
	return (
		<nav className="fb-crumbs" aria-label="Path">
			<ol>
				{crumbs.map((crumb, index) => (
					<li key={crumb.path}>
						{index > 0 ? <Icon name="chevron-right" size="xs" /> : null}
						<button
							type="button"
							className={clsx(
								index === crumbs.length - 1 && "is-last",
								drag?.over === crumb.path && "is-drop",
							)}
							aria-current={index === crumbs.length - 1 ? "page" : undefined}
							onClick={() => onOpen(crumb.path)}
							onDragOver={(event) => {
								if (!drag?.canDrop(crumb.path, event)) return;
								event.preventDefault();
								event.stopPropagation();
								drag.setOver(crumb.path);
							}}
							onDragLeave={() => {
								if (drag?.over === crumb.path) drag.setOver(null);
							}}
							onDrop={(event) => {
								if (!drag?.canDrop(crumb.path, event)) return;
								event.preventDefault();
								event.stopPropagation();
								drag.setOver(null);
								drag.onDrop(crumb.path, event);
							}}
						>
							{crumb.name}
						</button>
					</li>
				))}
			</ol>
		</nav>
	);
}

/**
 * A file browser for the host: a folder tree and the folder's list, with an editor for text files, upload by drag
 * and drop, download, and new, rename and delete. It takes the files of the login user (the server decides who that
 * is) and knows nothing about routes or the terminal: a host page hands it `initialPath` and, if it can, `onOpenInTerminal`.
 */
export function FilesBrowser({
	initialPath,
	followInitialPath = false,
	onOpenInTerminal,
	onShareLink,
	onPathChange,
	file,
	onFileChange,
	sidebarSlot,
	onDirtyChange,
	onUploadingChange,
	paneLabel,
	traySlot,
	root,
	rootLabel,
	readOnly: frozen = false,
	readOnlyNote,
	decorate,
	banner,
	barExtra,
	onChanged,
	className,
}: FilesBrowserProps) {
	const api = useFilesApi();
	const machine = useFilesTarget();
	// A narrow app frame (a narrow window, the phone): the uploads are a bar that opens a sheet, the tree is a sheet too.
	const host = useAppHost();
	const wideFrame = useWideLayout();
	const compact = host !== null && !wideFrame;
	const [treeOpen, setTreeOpen] = useState(false);
	// A session that only watches (a machine's terminal): changes are offered but refused. `frozen` hides them instead.
	const readOnly = machine?.readOnly === true || frozen;
	/** A path inside the root stays; any other goes to the root. */
	const confine = useCallback(
		(path: string) =>
			root === undefined || isWithin(path, root) ? path : root,
		[root],
	);
	const toast = useToast();
	const readOnlyText = frozen
		? (readOnlyNote ?? FROZEN_MESSAGE)
		: WATCHING_MESSAGE;
	const refuse = (what?: string) =>
		toast(what ?? readOnlyText, { kind: "info" });
	const queryClient = useQueryClient();
	const download = useDownload();
	const downloadZip = useArchiveDownload();
	const home = useQuery({
		queryKey: api.homeKey,
		queryFn: api.home,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const start = root === undefined ? initialPath : confine(initialPath ?? root);
	const [cwd, setCwd] = useState<string | undefined>(start);
	const [navigated, setNavigated] = useState(false);
	const [notice, setNotice] = useState<string>();
	const current = cwd ?? home.data?.home;
	const places = home.data?.places ?? [];
	const [showHidden, setShowHidden] = useStoredBool("neo.files.hidden", false);
	const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({
		key: "name",
		dir: "asc",
	});
	const [selected, setSelected] = useState<string | null>(null);
	// The items ticked for a bulk action (the checkbox column), apart from `selected`, the row that has the focus.
	const [checked, setChecked] = useState<Checked>(NOTHING);
	const [selectMode, setSelectMode] = useState(false);
	const [editing, setEditing] = useState<string | null>(file ?? null);
	// The file in the preview dialog.
	const [previewing, setPreviewing] = useState<string | null>(null);
	const [dialog, setDialog] = useState<Dialog | null>(null);
	const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
	const [typing, setTyping] = useState<string | null>(null);
	const [dragging, setDragging] = useState(false);
	const dirty = useRef(false);
	const picker = useRef<HTMLInputElement>(null);
	const folderPicker = useRef<HTMLInputElement>(null);
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(
		() => new Set(ancestorsOf(start ?? "/")),
	);

	const listing = useQuery({
		queryKey: api.listKey(current ?? ""),
		queryFn: () => api.list(current as string),
		enabled: current !== undefined,
		retry: false,
	});

	const changed = useRef(onChanged);
	changed.current = onChanged;
	const refreshDir = useCallback(
		(dir: string) => {
			changed.current?.();
			return queryClient.invalidateQueries({ queryKey: api.listKey(dir) });
		},
		[queryClient, api],
	);
	// Zips that were just uploaded and not yet asked about (one question at a time). Folder uploads never ask.
	const [zips, setZips] = useState<{ dir: string; name: string }[]>([]);
	const uploads = useUploads({
		maxBytes: home.data?.maxUploadBytes,
		onSettled: (dir) => void refreshDir(dir),
		onDone: (upload) => {
			if (isZip(upload.name) && !readOnly) setZips((all) => [...all, upload]);
		},
	});
	const folders = useFolderUploads({
		onSettled: (dir) => void refreshDir(dir),
	});
	const uploading =
		uploads.items.some(
			(item) =>
				item.state === "queued" ||
				item.state === "checking" ||
				item.state === "uploading" ||
				item.state === "exists",
		) ||
		folders.items.some(
			(item) =>
				item.state === "queued" ||
				item.state === "checking" ||
				item.state === "uploading" ||
				item.state === "exists",
		);
	useEffect(() => {
		onUploadingChange?.(uploading);
	}, [uploading, onUploadingChange]);

	// The start folder is gone or unreadable: say so and show home instead (only before the person went anywhere).
	useEffect(() => {
		if (
			root !== undefined ||
			!listing.isError ||
			navigated ||
			!home.data ||
			current === home.data.home
		)
			return;
		setNotice(
			`${current} could not be opened (${errorText(listing.error)}). Showing your home folder instead.`,
		);
		setCwd(home.data.home);
	}, [listing.isError, listing.error, navigated, home.data, current, root]);

	// The last folder this browser showed (and told its host about): an `initialPath` that differs from it was set by the
	// host (a folder opened onto this window), not echoed back from here.
	const reported = useRef<string | undefined>(initialPath);
	useEffect(() => {
		if (current) {
			setExpanded((open) => new Set([...open, ...ancestorsOf(current)]));
			reported.current = current;
			onPathChange?.(current);
		}
	}, [current, onPathChange]);

	const setDirty = useCallback(
		(value: boolean) => {
			dirty.current = value;
			onDirtyChange?.(value);
		},
		[onDirtyChange],
	);

	/** Runs `action`, after asking when the editor holds unsaved text that the action would drop. */
	const leaveEditor = useCallback((action: () => void) => {
		if (dirty.current) setPendingLeave(() => action);
		else action();
	}, []);

	const go = useCallback(
		(path: string) =>
			leaveEditor(() => {
				setNavigated(true);
				setNotice(undefined);
				setEditing(null);
				setPreviewing(null);
				setSelected(null);
				setChecked(NOTHING);
				setCwd(confine(path));
			}),
		[leaveEditor, confine],
	);

	useEffect(() => {
		if (
			followInitialPath &&
			initialPath !== undefined &&
			initialPath !== reported.current
		)
			go(initialPath);
	}, [followInitialPath, initialPath, go]);

	// The file in the editor is told to the host (which keeps it in its address). A `file` that differs from the last one
	// reported was set by the host (a link, the navigation bar's back): the editor follows it, after the unsaved-changes
	// question. Only a host that listens (`onFileChange`) controls it.
	const reportedFile = useRef<string | null>(file ?? null);
	useEffect(() => {
		reportedFile.current = editing;
		onFileChange?.(editing);
	}, [editing, onFileChange]);
	useEffect(() => {
		if (!onFileChange) return;
		const wanted = file ?? null;
		if (wanted === reportedFile.current) return;
		reportedFile.current = wanted;
		leaveEditor(() => setEditing(wanted));
	}, [file, onFileChange, leaveEditor]);

	const visible = useMemo(() => {
		const all = listing.data?.entries ?? [];
		return sortEntries(
			showHidden ? all : all.filter((e) => !e.name.startsWith(".")),
			sort.key,
			sort.dir,
		);
	}, [listing.data, showHidden, sort]);
	const hiddenCount = (listing.data?.entries.length ?? 0) - visible.length;
	const order = useMemo(() => visible.map((e) => e.name), [visible]);
	const byName = useMemo(
		() => new Map((listing.data?.entries ?? []).map((e) => [e.name, e])),
		[listing.data],
	);

	// An item that left the folder (deleted, renamed, moved away) is no longer ticked.
	useEffect(() => {
		setChecked((c) => prune(c, order));
	}, [order]);

	const onCheck = useCallback(
		(name: string, keys: ClickKeys) =>
			setChecked((c) =>
				keys.shift ? range(c, order, name, keys.toggle) : toggle(c, name),
			),
		[order],
	);
	const onCheckAll = useCallback(
		(on: boolean) => setChecked(on ? selectAll(order) : NOTHING),
		[order],
	);
	const ticked = useMemo(
		() => order.filter((name) => checked.names.has(name)),
		[order, checked],
	);
	const tickedFolders = ticked.filter(
		(name) => byName.get(name)?.type === "dir",
	).length;

	const open = (entry: FileEntry) => {
		if (!current) return;
		const path = joinPath(current, entry.name);
		if (isFolder(entry)) go(path);
		else if (isRegular(entry)) {
			const kind = previewKindOf(entry.name);
			if (kind === null) leaveEditor(() => setEditing(path));
			else if (kind !== "pdf") leaveEditor(() => setPreviewing(path));
			// Safari on iOS shows only the first page of a PDF in a tab, so it is downloaded there.
			else if (isIOS(navigator.userAgent, navigator.maxTouchPoints))
				void download(path);
			else openInTab(previewUrl(path, api.where));
		} else toast("This kind of file cannot be opened here", { kind: "info" });
	};

	/** What `decorate` says about an entry of the folder shown. */
	const decorOf = (entry: FileEntry) =>
		current && decorate ? decorate(joinPath(current, entry.name), entry) : null;
	/** A file the host page has made read-only (the stack's compose.yaml): it is not renamed, moved or deleted here. */
	const pinned = (name: string) => {
		const entry = byName.get(name);
		return entry !== undefined && decorOf(entry)?.readOnly === true;
	};

	const act = (action: EntryAction, entry: FileEntry) => {
		if (action === "open") open(entry);
		else if (readOnly) refuse();
		else if (pinned(entry.name)) refuse(pinnedMessage(entry.name));
		else if (
			action === "delete" &&
			checked.names.has(entry.name) &&
			ticked.length > 1
		)
			setDialog({ kind: "bulkDelete", names: ticked });
		else setDialog({ kind: action, entry });
	};

	/** Zip of the ticked items; a single ticked file is downloaded as it is. */
	const downloadTicked = () => {
		if (!current || ticked.length === 0) return;
		const only =
			ticked.length === 1 ? byName.get(ticked[0] as string) : undefined;
		if (only && isRegular(only) && !isFolder(only))
			void download(joinPath(current, only.name));
		else void downloadZip(current, ticked);
	};
	const askBulk = (kind: "delete" | "Move" | "Copy") => {
		if (readOnly) {
			refuse();
			return;
		}
		const held = kind === "Copy" ? undefined : ticked.find(pinned);
		if (held !== undefined) {
			refuse(pinnedMessage(held));
			return;
		}
		setDialog(
			kind === "delete"
				? { kind: "bulkDelete", names: ticked }
				: { kind: "pick", verb: kind, names: ticked },
		);
	};

	const menuFor = (entry: FileEntry): MenuItem[] => {
		if (!current) return [];
		const path = joinPath(current, entry.name);
		// Looked at, not edited: a frozen browser, or a file that opens in the preview.
		const viewed =
			frozen || (isRegular(entry) && previewKindOf(entry.name) !== null);
		const items: MenuItem[] = [
			{
				label: isFolder(entry) || viewed ? "Open" : "Edit",
				icon: isFolder(entry) ? "folder" : viewed ? "eye" : "edit",
				onSelect: () => open(entry),
				disabled: !isFolder(entry) && !isRegular(entry),
			},
		];
		if (isRegular(entry) && !isFolder(entry))
			items.push({
				label: "Download",
				icon: "download",
				onSelect: () => void download(path),
			});
		if (entry.type === "dir")
			items.push({
				label: "Download as zip",
				icon: "download",
				onSelect: () => void downloadZip(current, [entry.name]),
			});
		items.push({
			label: "Info",
			icon: "info",
			onSelect: () => setDialog({ kind: "info", entry }),
		});
		// A read-only browser offers looking and downloading only.
		if (frozen) return items;
		if (entry.type === "file" && isZip(entry.name))
			items.push({
				label: "Extract…",
				icon: "archive",
				onSelect: () =>
					readOnly ? refuse() : setDialog({ kind: "extract", entry }),
				disabled: readOnly,
			});
		const held = pinned(entry.name);
		if (entry.type === "file" || entry.type === "dir") {
			items.push({
				label: "Move to…",
				icon: "arrow-right",
				onSelect: () =>
					readOnly
						? refuse()
						: setDialog({ kind: "pick", verb: "Move", names: [entry.name] }),
				disabled: readOnly || held,
			});
			items.push({
				label: "Copy to…",
				icon: "copy",
				onSelect: () =>
					readOnly
						? refuse()
						: setDialog({ kind: "pick", verb: "Copy", names: [entry.name] }),
				disabled: readOnly,
			});
		}
		items.push({
			label: "Rename",
			icon: "edit",
			kbd: "F2",
			onSelect: () => act("rename", entry),
			disabled: readOnly || held,
		});
		items.push({
			label: "Copy path",
			icon: "copy",
			onSelect: () =>
				void copyText(path).then(() =>
					toast("Path copied", { kind: "success" }),
				),
		});
		// A copy is read, not changed, so it is offered whenever the browser is not frozen (`frozen` returned above).
		if (onShareLink && (entry.type === "file" || entry.type === "dir")) {
			items.push({
				label: "Share link",
				icon: "link",
				onSelect: () => onShareLink(path, entry),
			});
		}
		if (onOpenInTerminal && isFolder(entry)) {
			items.push({
				label: "Open in terminal",
				icon: "terminal",
				onSelect: () => onOpenInTerminal(path),
			});
		}
		items.push({ divider: true });
		items.push({
			label: "Delete",
			icon: "trash",
			danger: true,
			kbd: "Del",
			onSelect: () => act("delete", entry),
			disabled: readOnly || held,
		});
		return items;
	};

	const onToggle = (path: string) =>
		setExpanded((open) => {
			const next = new Set(open);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});

	const createItem = async (type: "file" | "dir", name: string) => {
		if (!current) return;
		const path = joinPath(current, name);
		await api.create(path, type);
		await refreshDir(current);
		setSelected(name);
		if (type === "file") setEditing(path);
	};
	const renameItem = async (entry: FileEntry, name: string) => {
		if (!current) return;
		await api.rename(joinPath(current, entry.name), joinPath(current, name));
		await refreshDir(current);
		setSelected(name);
	};
	const deleteItem = async (entry: FileEntry, recursive: boolean) => {
		if (!current) return;
		const path = joinPath(current, entry.name);
		await api.remove(path, recursive);
		queryClient.removeQueries({ queryKey: api.listKey(path) });
		if (editing === path || editing?.startsWith(`${path}/`)) setEditing(null);
		setSelected(null);
		await refreshDir(current);
		toast(`Deleted ${entry.name}`, { kind: "success" });
	};

	const takenNames = useMemo(
		() => new Set((listing.data?.entries ?? []).map((e) => e.name)),
		[listing.data],
	);

	/** What the bulk actions leave behind: failed items stay ticked, the others are done; the lists are read again. */
	const settleBatch = (verb: string, results: BatchResult[] | null) => {
		if (!results) return;
		toast(summarize(verb, results), {
			kind: results.every((r) => r.ok) ? "success" : "warn",
		});
		const failed = results.filter((r) => !r.ok).map((r) => r.name);
		setChecked(
			failed.length === 0
				? NOTHING
				: { names: new Set(failed), anchor: failed[0] ?? null },
		);
		setSelected(null);
	};
	const deleteTicked = async (
		names: string[],
		onProgress: (n: number) => void,
	) => {
		if (!current) return [];
		const results = await runBatch(
			names,
			async (name) => {
				const path = joinPath(current, name);
				// A link is deleted, not what it points at; a folder goes with everything in it (the dialog said so).
				await api.remove(path, byName.get(name)?.type === "dir");
				queryClient.removeQueries({ queryKey: api.listKey(path) });
				if (editing === path || editing?.startsWith(`${path}/`))
					setEditing(null);
			},
			{ onProgress: (done) => onProgress(done) },
		);
		await refreshDir(current);
		return results;
	};
	const moveOrCopy = async (
		verb: "Move" | "Copy",
		names: string[],
		to: string,
		onProgress: (n: number) => void,
		/** The folder the names are in (another pane's folder for a drop from there). */
		dir = current,
	) => {
		if (!current || !dir) return [];
		// A copy beside the original gets a new name; anywhere else the name stays and a taken name is the server's "already exists".
		const used = new Set(
			dir === current
				? takenNames
				: (
						queryClient.getQueryData<{ entries: FileEntry[] }>(api.listKey(dir))
							?.entries ?? []
					).map((e) => e.name),
		);
		const targetName = (name: string) => {
			if (verb !== "Copy" || to !== dir) return name;
			const chosen = copyName(name, used);
			used.add(chosen);
			return chosen;
		};
		const results = await runBatch(
			names,
			async (name) => {
				const from = joinPath(dir, name);
				const dest = joinPath(to, targetName(name));
				if (verb === "Move") {
					await api.rename(from, dest);
					queryClient.removeQueries({ queryKey: api.listKey(from) });
				} else await api.copy(from, dest);
			},
			{
				onProgress: (done) => onProgress(done),
				concurrency: verb === "Copy" ? 1 : 3,
			},
		);
		// Both folders are read again wherever they are shown: every pane and window that lists them shares these queries.
		await Promise.all([refreshDir(dir), refreshDir(to)]);
		return results;
	};

	// Dragging rows onto a folder row, a crumb or the list moves them, and Alt (Option) held at the drop copies. The drag
	// carries a private type, so it never looks like an upload (the pane only reacts to "Files"), and its data says where the
	// rows come from, so a pane of another window can take the drop. Dragging a ticked row takes all ticked rows with it.
	const [overRow, setOverRow] = useState<string | null>(null);
	const [overCrumb, setOverCrumb] = useState<string | null>(null);
	const [overPane, setOverPane] = useState(false);
	// Names this pane among the panes of the page: the drag it starts says so, and its ticks are the ones to clear after a drop.
	const paneId = useId();
	useEffect(() => {
		const end = () => {
			endDrag();
			setOverRow(null);
			setOverCrumb(null);
			setOverPane(false);
		};
		window.addEventListener("dragend", end);
		window.addEventListener("drop", end);
		return () => {
			window.removeEventListener("dragend", end);
			window.removeEventListener("drop", end);
			end();
		};
	}, []);
	// A read-only pane takes the drop (it says why it refuses) but does not light up as if it would.
	const lightRow = readOnly ? () => {} : setOverRow;
	const lightCrumb = readOnly ? () => {} : setOverCrumb;
	const hasMove = (event: DragEvent) =>
		event.dataTransfer.types.includes(MOVE_TYPE);
	/** Whether the drag is one of rows. Only the type can be told while it is over (the data is readable at the drop); the cursor says copy or move. */
	const acceptsMove = (event: DragEvent) => {
		if (!hasMove(event)) return false;
		event.dataTransfer.dropEffect = event.altKey ? "copy" : "move";
		return true;
	};
	const dropRows = async (event: DragEvent, to: string) => {
		// The data can only be read here, in the event itself.
		const payload = decodeMove(event.dataTransfer.getData(MOVE_TYPE));
		if (!payload || !current) return;
		// A drag that started in this page, and is the one the data describes. The token alone is not proof: it leaves the page
		// with the data when a row is dropped on another site, which could then make payloads of its own.
		const drag = dragStarted();
		if (
			!drag ||
			drag.dir !== payload.dir ||
			drag.names.length !== payload.names.length ||
			!drag.names.every((name, at) => name === payload.names[at])
		)
			return;
		const decision = decideDrop({
			payload,
			to,
			toTarget: machine?.machine ?? "host",
			altKey: event.altKey,
			readOnly,
			readOnlyMessage: readOnlyText,
			sideOf: (path) => sideOf(path, places),
			// What the page marks read-only is known only for the folder this pane shows.
			pinned: (path) => payload.dir === current && pinned(baseName(path)),
		});
		if (decision.kind === "nothing") return;
		if (decision.kind === "refuse") {
			toast(decision.message, { kind: readOnly ? "info" : "warn" });
			return;
		}
		const verb = decision.kind === "copy" ? "Copy" : "Move";
		const past = decision.kind === "copy" ? "Copied" : "Moved";
		// The ticks that follow the result are those of the pane the rows came from, when this is that pane (another pane
		// drops its own ticked rows when its list is read again). Asked now: the drag is over before the batch is.
		const here = drag.pane === paneId;
		const results = await moveOrCopy(
			verb,
			payload.names,
			to,
			() => {},
			payload.dir,
		);
		const first = results.find((r) => !r.ok);
		if (!first) {
			if (here) settleBatch(past, results);
			else toast(summarize(past, results), { kind: "success" });
			return;
		}
		// Say why, once: the first refusal is usually the reason for the others too.
		toast(`${summarize(past, results)}. ${first.name}: ${first.error}`, {
			kind: "warn",
		});
		if (!here) return;
		setChecked({
			names: new Set(results.filter((r) => !r.ok).map((r) => r.name)),
			anchor: first.name,
		});
		setSelected(null);
	};
	const rowDrag: RowDrag = {
		onStart: (entry, event) => {
			if (!current) return false;
			const names = checked.names.has(entry.name)
				? [...checked.names]
				: [entry.name];
			// What the page marks read-only is known only here, not to the pane that takes the drop: it does not leave.
			const held = names.find(pinned);
			if (held !== undefined) {
				refuse(pinnedMessage(held));
				return false;
			}
			startDrag({ pane: paneId, dir: current, names });
			event.dataTransfer.effectAllowed = "copyMove";
			event.dataTransfer.setData(
				MOVE_TYPE,
				encodeMove({
					target: machine?.machine ?? "host",
					session: machine?.sessionId,
					dir: current,
					names,
				}),
			);
			return true;
		},
		// A folder row that is one of the rows being dragged is no place to drop them (known only to the pane they came from).
		canDrop: (entry, event) => {
			const drag = dragStarted();
			if (
				drag?.pane === paneId &&
				drag.dir === current &&
				drag.names.includes(entry.name)
			)
				return false;
			return entry.type === "dir" && acceptsMove(event);
		},
		onDrop: (entry, event) =>
			void dropRows(event, joinPath(current ?? "/", entry.name)),
		over: overRow,
		setOver: lightRow,
	};
	const crumbDrag: CrumbDrag | undefined = current
		? {
				over: overCrumb,
				setOver: lightCrumb,
				canDrop: (_path, event) => acceptsMove(event),
				onDrop: (path, event) => void dropRows(event, path),
			}
		: undefined;

	// Drag and drop: files and folders go up. The entries must be taken from the drop right here, in the event: the browser
	// empties the list as soon as the handler returns.
	const onDrop = (event: DragEvent) => {
		event.preventDefault();
		setDragging(false);
		if (!current) return;
		if (readOnly) {
			refuse();
			return;
		}
		const files: File[] = [];
		const dropped: FileSystemDirectoryEntry[] = [];
		for (const item of [...event.dataTransfer.items]) {
			if (item.kind !== "file") continue;
			const entry = item.webkitGetAsEntry?.();
			if (entry?.isDirectory) {
				dropped.push(entry as FileSystemDirectoryEntry);
				continue;
			}
			const file = item.getAsFile();
			if (file) files.push(file);
		}
		if (files.length > 0) uploads.add(files, current);
		if (dropped.length > 0) {
			const dir = current;
			const limits = planLimits(
				home.data?.maxUploadBytes ?? FILES.DEFAULT_MAX_UPLOAD_BYTES,
			);
			void Promise.all(dropped.map((entry) => planFromEntry(entry, limits)))
				.then((results) => folders.add(results, dir))
				.catch(() =>
					toast("The dropped folder could not be read", { kind: "error" }),
				);
		}
	};
	const hasFiles = (event: DragEvent) =>
		[...event.dataTransfer.types].includes("Files");

	const goTyped = (event: FormEvent) => {
		event.preventDefault();
		const target = resolveTyped(
			typing ?? "",
			current ?? "/",
			home.data?.home ?? "/",
		);
		if (target) {
			go(target);
			setTyping(null);
		}
	};

	const listError =
		listing.isError &&
		(root !== undefined ||
			navigated ||
			!home.data ||
			current === home.data.home)
			? listing.error
			: null;

	// On a compact frame an open file is a screen of its own (the navigation bar's back returns to the folder): the folder's
	// toolbar and notices are not drawn over it. They stay mounted, so a running upload or an open menu is not lost.
	const editorScreen = compact && editing !== null;
	const treeOf = (onOpen: (path: string) => void) => (
		<FileTree
			home={root === undefined ? home.data?.home : undefined}
			root={root}
			rootLabel={rootLabel}
			current={current ?? ""}
			expanded={expanded}
			showHidden={showHidden}
			api={api}
			onToggle={onToggle}
			onOpen={onOpen}
		/>
	);

	// The folder's actions are not offered while a file is open in the editor (P-72): they would act on the folder behind it.
	const folderActions = editing === null;
	// A pane of a split window is narrow: its rare actions are one menu.
	const inSplit = paneLabel !== undefined;
	const uploadBlocked = !current || listing.isError || readOnly;
	const toggleSelect = () => {
		if (selectMode) setChecked(NOTHING);
		setSelectMode(!selectMode);
	};

	let content: React.ReactNode;
	if (editing) {
		const editEntry = byName.get(baseName(editing));
		const editDecor =
			editEntry && decorate ? decorate(editing, editEntry) : null;
		content = (
			<FileEditor
				key={editing}
				path={editing}
				readOnly={frozen || editDecor?.readOnly === true}
				note={editDecor?.note}
				onSaved={() => changed.current?.()}
				onClose={() => setEditing(null)}
				onDirtyChange={setDirty}
			/>
		);
	} else if (current === undefined && home.isError) {
		// The machine cannot be reached or cannot run the helper (no Node.js there, a stopped machine): the server says what to do.
		content = (
			<div className="fb-state">
				<Empty
					icon="alert-circle"
					title={
						machine
							? `Cannot open the files of ${machine.machine}`
							: "Cannot open the files"
					}
					text={errorText(home.error)}
					actions={
						<Button icon="refresh" onClick={() => void home.refetch()}>
							Try again
						</Button>
					}
				/>
			</div>
		);
	} else if (current === undefined || listing.isPending) {
		content = (
			<div className="fb-state" aria-busy="true">
				<Skeleton lines={7} />
			</div>
		);
	} else if (listError) {
		const code = neoCode(listError);
		content = (
			<div className="fb-state">
				<Empty
					icon="alert-circle"
					title={
						code === "NOT_FOUND"
							? "This folder is not there"
							: code === "FORBIDDEN"
								? "No access"
								: "Cannot show this folder"
					}
					text={errorText(listError)}
					actions={
						<>
							{current !== "/" && current !== root ? (
								<Button icon="arrow-up" onClick={() => go(parentOf(current))}>
									Parent folder
								</Button>
							) : null}
							{root === undefined && home.data && current !== home.data.home ? (
								<Button
									icon="folder"
									onClick={() => go((home.data as { home: string }).home)}
								>
									Home
								</Button>
							) : null}
							<Button icon="refresh" onClick={() => void listing.refetch()}>
								Try again
							</Button>
						</>
					}
				/>
			</div>
		);
	} else if (visible.length === 0) {
		content = (
			<div className="fb-state">
				<Empty
					icon="folder"
					title="This folder is empty"
					text={
						hiddenCount > 0
							? `${hiddenCount} hidden ${hiddenCount === 1 ? "item is" : "items are"} not shown.`
							: frozen
								? "There are no files here."
								: "Drop files here to upload them, or create a file or folder."
					}
					actions={
						hiddenCount > 0 ? (
							<Button icon="eye" onClick={() => setShowHidden(true)}>
								Show hidden files
							</Button>
						) : undefined
					}
				/>
			</div>
		);
	} else {
		content = (
			<div className="fb-scroll">
				<FileList
					entries={visible}
					sort={sort}
					onSort={(key) =>
						setSort((s) =>
							s.key === key
								? { key, dir: s.dir === "asc" ? "desc" : "asc" }
								: { key, dir: "asc" },
						)
					}
					selected={selected}
					onSelect={setSelected}
					onAction={act}
					menuFor={menuFor}
					checked={checked.names}
					selectMode={selectMode}
					onCheck={onCheck}
					onCheckAll={onCheckAll}
					readOnly={readOnly}
					drag={rowDrag}
					badgeOf={decorate ? (entry) => decorOf(entry)?.badge : undefined}
				/>
				{listing.data?.truncated ? (
					<p className="fb-note">
						Only the first {listing.data.entries.length.toLocaleString()}{" "}
						entries are shown.
					</p>
				) : null}
			</div>
		);
	}

	return (
		<div className={clsx("fb", className)}>
			{machine ? (
				<div className="fb-machine" role="status">
					<Icon name="monitor" size="sm" />
					<span className="fb-machine-text">
						Files in the machine <b>{home.data?.machine ?? machine.machine}</b>
						{home.data?.user ? <> as {home.data.user}</> : null}
					</span>
					{readOnly ? (
						<span className="fb-machine-note" title={WATCHING_MESSAGE}>
							View only: take the session over to change files
						</span>
					) : null}
				</div>
			) : null}
			<div className="fb-bar" hidden={editorScreen}>
				{paneLabel ? <span className="fb-pane-tag">{paneLabel}</span> : null}
				{places.length > 1 &&
				root === undefined &&
				sidebarSlot === undefined &&
				!compact ? (
					<Select
						aria-label="Place"
						value={placeOf(current, places)?.id ?? ""}
						options={places.map((p) => ({
							value: p.id,
							label: p.label,
							disabled: !p.available,
						}))}
						onChange={(event) => {
							const place = places.find((p) => p.id === event.target.value);
							if (place) go(place.path);
						}}
					/>
				) : null}
				<Tip text="Parent folder">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="arrow-up"
						aria-label="Parent folder"
						disabled={!current || current === "/" || current === root}
						onClick={() => current && go(parentOf(current))}
					/>
				</Tip>
				<Tip text="Refresh">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="refresh"
						aria-label="Refresh"
						disabled={!current}
						onClick={() => current && void refreshDir(current)}
					/>
				</Tip>
				{typing !== null ? (
					<form className="fb-addr" onSubmit={goTyped}>
						<Input
							aria-label="Go to path"
							mono
							autoFocus
							value={typing}
							onChange={(e) => setTyping(e.target.value)}
							onKeyDown={(e) => e.key === "Escape" && setTyping(null)}
							onBlur={() => setTyping(null)}
							placeholder="/path/to/folder or ~"
						/>
					</form>
				) : (
					<>
						{current ? (
							<Breadcrumbs
								path={current}
								root={root}
								rootLabel={rootLabel}
								onOpen={go}
								drag={crumbDrag}
							/>
						) : (
							<span className="grow" />
						)}
						<Tip text="Type a path">
							<Button
								variant="ghost"
								size="sm"
								iconOnly
								icon="edit"
								aria-label="Type a path"
								disabled={!current}
								onClick={() => setTyping(current ?? "")}
							/>
						</Tip>
					</>
				)}
				{compact && sidebarSlot === undefined ? (
					<Tip text="Folder tree">
						<Button
							variant="ghost"
							size="sm"
							iconOnly
							icon="layers"
							aria-label="Folder tree"
							aria-haspopup="dialog"
							onClick={() => setTreeOpen(true)}
						/>
					</Tip>
				) : null}
				{folderActions ? (
					<Tip text={showHidden ? "Hide hidden files" : "Show hidden files"}>
						<Button
							variant="ghost"
							size="sm"
							iconOnly
							icon={showHidden ? "eye" : "eye-off"}
							aria-label="Show hidden files"
							aria-pressed={showHidden}
							title={compact ? "Show hidden files" : undefined}
							onClick={() => setShowHidden(!showHidden)}
						/>
					</Tip>
				) : null}
				{onOpenInTerminal && current ? (
					<Tip text="Open this folder in the terminal">
						<Button
							variant="ghost"
							size="sm"
							iconOnly
							icon="terminal"
							aria-label="Open this folder in the terminal"
							title={compact ? "Open this folder in the terminal" : undefined}
							onClick={() => onOpenInTerminal(current)}
						/>
					</Tip>
				) : null}
				{barExtra}
				{frozen || !folderActions ? null : (
					<Menu
						align="end"
						label="New"
						items={[
							{
								label: "New file",
								icon: "file-text",
								onSelect: () => setDialog({ kind: "new", type: "file" }),
							},
							{
								label: "New folder",
								icon: "folder",
								onSelect: () => setDialog({ kind: "new", type: "dir" }),
							},
							// The rare one of the upload buttons lives here where the bar is narrow.
							...(compact && !inSplit
								? [
										{
											label: "Upload folder",
											icon: "folder" as const,
											disabled: uploadBlocked,
											onSelect: () => folderPicker.current?.click(),
										},
									]
								: []),
						]}
						trigger={
							<Button
								size="sm"
								icon="plus"
								disabled={!current || listing.isError || readOnly}
								aria-label="New"
							>
								New
							</Button>
						}
					/>
				)}
				{folderActions && !inSplit ? (
					<Tip text="Tick items to download, move, copy or delete several at once">
						<Button
							size="sm"
							variant={selectMode ? "primary" : undefined}
							icon="check-circle"
							aria-pressed={selectMode}
							disabled={!current || listing.isError}
							onClick={toggleSelect}
						>
							Select
						</Button>
					</Tip>
				) : null}
				{frozen || !folderActions || inSplit ? null : (
					<>
						<Button
							size="sm"
							icon="upload"
							disabled={uploadBlocked}
							disabledReason={
								readOnly ? "Take the session over to upload" : undefined
							}
							onClick={() => picker.current?.click()}
						>
							Upload
						</Button>
						{compact ? null : (
							<Button
								size="sm"
								icon="folder"
								disabled={uploadBlocked}
								disabledReason={
									readOnly ? "Take the session over to upload" : undefined
								}
								onClick={() => folderPicker.current?.click()}
							>
								Upload folder
							</Button>
						)}
					</>
				)}
				{inSplit && folderActions ? (
					// A split pane is narrow: what is not "New" is one row of one menu (the labels say what each does).
					<Menu
						align="end"
						label="More"
						items={[
							{
								label: selectMode ? "Stop selecting" : "Select items",
								icon: "check-circle",
								disabled: !current || listing.isError,
								onSelect: toggleSelect,
							},
							...(frozen
								? []
								: [
										{
											label: "Upload files",
											icon: "upload" as const,
											disabled: uploadBlocked,
											onSelect: () => picker.current?.click(),
										},
										{
											label: "Upload folder",
											icon: "folder" as const,
											disabled: uploadBlocked,
											onSelect: () => folderPicker.current?.click(),
										},
									]),
						]}
						trigger={
							<Button
								size="sm"
								variant="ghost"
								iconOnly
								icon="more-horizontal"
								aria-label="More actions"
							/>
						}
					/>
				) : null}
				<input
					ref={folderPicker}
					type="file"
					multiple
					hidden
					// biome-ignore lint/suspicious/noExplicitAny: webkitdirectory is not among React's input attributes
					{...({ webkitdirectory: "" } as any)}
					aria-label="Choose a folder to upload"
					data-testid="fb-folder-picker"
					onChange={(event) => {
						if (current && event.target.files) {
							const limits = planLimits(
								home.data?.maxUploadBytes ?? FILES.DEFAULT_MAX_UPLOAD_BYTES,
							);
							folders.add(
								planFromPicked([...event.target.files], limits),
								current,
							);
						}
						event.target.value = "";
					}}
				/>
				<input
					ref={picker}
					type="file"
					multiple
					hidden
					aria-label="Choose files to upload"
					data-testid="fb-picker"
					onChange={(event) => {
						if (current && event.target.files)
							uploads.add([...event.target.files], current);
						event.target.value = "";
					}}
				/>
			</div>
			{editorScreen ? null : notice ? (
				<Banner kind="info">{notice}</Banner>
			) : null}
			{editorScreen ? null : frozen && readOnlyNote ? (
				<Banner kind="info">{readOnlyNote}</Banner>
			) : null}
			{editorScreen ? null : banner}
			{editorScreen ? null : ticked.length > 0 ? (
				<BulkBar
					count={ticked.length}
					folders={tickedFolders}
					readOnly={readOnly}
					changes={!frozen}
					onDownload={downloadTicked}
					onMove={() => askBulk("Move")}
					onCopy={() => askBulk("Copy")}
					onDelete={() => askBulk("delete")}
					onClear={() => setChecked(NOTHING)}
				/>
			) : null}
			<div className="fb-main">
				{sidebarSlot === undefined ? (
					<nav className="fb-tree" aria-label="Folder tree">
						{treeOf(go)}
					</nav>
				) : null}
				<section
					className={clsx(
						"fb-pane",
						dragging && "is-drag",
						// rows over the list (not over a folder row, which has its own highlight): they would land in this folder
						overPane && overRow === null && "is-over",
					)}
					aria-label={`${editing ? "Editor" : "Files"}${paneLabel ? `, ${paneLabel.toLowerCase()}` : ""}`}
					onDragEnter={(e) => {
						if (frozen || !hasFiles(e)) return;
						e.preventDefault();
						setDragging(true);
					}}
					onDragOver={(e) => {
						if (hasFiles(e)) e.preventDefault();
						else if (!editing && current && acceptsMove(e)) {
							e.preventDefault();
							if (!readOnly) setOverPane(true);
						}
					}}
					onDragLeave={(e) => {
						if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
							setDragging(false);
							setOverPane(false);
						}
					}}
					onDrop={(e) => {
						// Rows from a pane of this window or another: they land in the folder shown here (a folder row or a crumb
						// has taken its own drop already and stopped it).
						if (hasMove(e)) {
							e.preventDefault();
							setOverPane(false);
							if (!editing && current) void dropRows(e, current);
							return;
						}
						onDrop(e);
					}}
				>
					{content}
					{dragging ? (
						<div className="fb-drop" aria-hidden="true">
							<Icon name="upload" size="lg" />
							<b>
								Drop files or folders to upload to{" "}
								{current ? baseName(current) || "/" : ""}
							</b>
						</div>
					) : null}
					{(() => {
						const tray = (
							<UploadTray
								uploads={uploads}
								folders={folders}
								compact={compact}
								paneLabel={paneLabel}
							/>
						);
						// null: the shared place at the foot of the window is not there yet (nothing is drawn meanwhile)
						if (traySlot === undefined) return tray;
						return traySlot ? createPortal(tray, traySlot) : null;
					})()}
				</section>
			</div>
			{sidebarSlot
				? createPortal(
						<>
							{places.length > 1 && root === undefined ? (
								<PlacesNav places={places} current={current} onOpen={go} />
							) : null}
							<div className="nx-nav fb-folders">
								<div className="nv-sec">
									<SidebarHeading title="Folders" />
								</div>
							</div>
							<nav className="fb-tree-side" aria-label="Folder tree">
								{treeOf(go)}
							</nav>
						</>,
						sidebarSlot,
					)
				: null}
			{compact ? (
				<Sheet
					open={treeOpen}
					onOpenChange={setTreeOpen}
					title="Folder tree"
					footer={
						<Button variant="primary" onClick={() => setTreeOpen(false)}>
							Done
						</Button>
					}
				>
					<nav className="fb-tree-sheet" aria-label="Folder tree">
						{treeOf((path) => {
							setTreeOpen(false);
							go(path);
						})}
					</nav>
				</Sheet>
			) : null}
			{dialog?.kind === "new" ? (
				<NameDialog
					title={dialog.type === "dir" ? "New folder" : "New file"}
					label="Name"
					submitLabel="Create"
					taken={takenNames}
					onSubmit={(name) => createItem(dialog.type, name)}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog?.kind === "rename" ? (
				<NameDialog
					title="Rename"
					label="New name"
					initial={dialog.entry.name}
					submitLabel="Rename"
					taken={takenNames}
					onSubmit={(name) => renameItem(dialog.entry, name)}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog?.kind === "delete" && current ? (
				<DeleteDialog
					entry={dialog.entry}
					path={joinPath(current, dialog.entry.name)}
					api={api}
					onConfirm={(recursive) => deleteItem(dialog.entry, recursive)}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog?.kind === "bulkDelete" && current ? (
				<BulkDeleteDialog
					names={dialog.names}
					entries={byName}
					onConfirm={(onProgress) => deleteTicked(dialog.names, onProgress)}
					onClose={(results) => {
						setDialog(null);
						settleBatch("Deleted", results);
					}}
				/>
			) : null}
			{dialog?.kind === "pick" && current ? (
				<FolderPickerDialog
					verb={dialog.verb}
					names={dialog.names}
					from={current}
					api={api}
					places={places}
					home={home.data?.home}
					root={root}
					rootLabel={rootLabel}
					onSubmit={(to, onProgress) =>
						moveOrCopy(dialog.verb, dialog.names, to, onProgress)
					}
					onClose={(results) => {
						setDialog(null);
						settleBatch(dialog.verb === "Move" ? "Moved" : "Copied", results);
					}}
				/>
			) : null}
			{dialog?.kind === "extract" && current ? (
				<ExtractDialog
					path={joinPath(current, dialog.entry.name)}
					afterUpload={false}
					api={api}
					onChanged={(dirs) => dirs.forEach((dir) => void refreshDir(dir))}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog?.kind === "info" && current ? (
				<InfoDialog
					path={joinPath(current, dialog.entry.name)}
					entry={dialog.entry}
					api={api}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{previewing && current ? (
				<FilePreview
					readOnly={frozen || pinned(baseName(previewing))}
					path={previewing}
					siblings={previewSiblings(current, visible)}
					api={api}
					onNavigate={setPreviewing}
					onEdit={(path) => {
						setPreviewing(null);
						setEditing(path);
					}}
					onDownload={(path) => void download(path)}
					onClose={() => setPreviewing(null)}
				/>
			) : null}
			{!dialog && zips[0] ? (
				<ExtractDialog
					key={joinPath(zips[0].dir, zips[0].name)}
					path={joinPath(zips[0].dir, zips[0].name)}
					afterUpload
					api={api}
					onChanged={(dirs) => dirs.forEach((dir) => void refreshDir(dir))}
					onClose={() => setZips((all) => all.slice(1))}
				/>
			) : null}
			{pendingLeave ? (
				<DiscardDialog
					name={editing ? baseName(editing) : ""}
					onKeep={() => {
						setPendingLeave(null);
						// the host may have moved the address away from the file that stays open
						reportedFile.current = editing;
						onFileChange?.(editing);
					}}
					onDiscard={() => {
						const action = pendingLeave;
						setPendingLeave(null);
						dirty.current = false;
						onDirtyChange?.(false);
						action();
					}}
				/>
			) : null}
		</div>
	);
}
