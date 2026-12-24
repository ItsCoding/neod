import {
	FILES,
	type FileEntry,
	type FilePlace,
	previewKindOf,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import {
	type DragEvent,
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
import { Dialog as Modal, Sheet } from "@/components/ui/dialog";
import type { MenuItem } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import {
	detectPlatform,
	inTerminal,
	isTyping,
} from "@/features/desktop/keyboard";
import { SidebarHeading } from "@/features/native/AppSidebar";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { errorText } from "@/features/settings/format";
import { isConfirmCancelled, neoCode } from "@/lib/errors";
import { copyText } from "@/lib/hooks";
import { useWindow } from "@/lib/window";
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
import {
	CHECKING,
	DeleteDialog,
	DiscardDialog,
	NameDialog,
	Question,
	useQuestion,
} from "./dialogs";
import {
	decideDrop,
	decodeMove,
	dragStarted,
	encodeMove,
	endDrag,
	MOVE_TYPE,
	startDrag,
} from "./drag";
import { ExtractDialog } from "./ExtractDialog";
import {
	BASICS_ONLY,
	type EntryCommand,
	EVERYTHING,
	entryActions,
} from "./entry-actions";
import { FileEditor } from "./FileEditor";
import { type EntryAction, FileList, type RowDrag } from "./FileList";
import { FilePreview } from "./FilePreview";
import { FileTree } from "./FileTree";
import { useFavorites } from "./favorites";
import { planFromEntry, planFromPicked, planLimits } from "./folder-plan";
import { GoToFolder } from "./GoToFolder";
import { useFilesHome } from "./home";
import { InfoDialog } from "./InfoDialog";
import { filesLayout } from "./layout";
import { MachinesNav } from "./machines/MachinesNav";
import {
	answerFor,
	badgeFor,
	type ChangeVerb,
	machineQuestion,
	markFor,
} from "./outside";
import { FilesToolbar } from "./parts/FilesToolbar";
import { FolderState } from "./parts/FolderState";
import type { CrumbDrag } from "./parts/PathCrumbs";
import {
	ancestorsOf,
	baseName,
	isFolder,
	isRegular,
	isWithin,
	isZip,
	joinPath,
	parentOf,
	previewUrl,
	type SortKey,
	sortEntries,
} from "./paths";
import { OwnPlacesNav, PlacesSidebar, ServersNav } from "./places";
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
import { useShareActions } from "./shares";
import { filesShortcut } from "./shortcut";
import {
	dragTargetOf,
	nameOf,
	useFilesTarget,
	watchingMessage,
} from "./target";
import { UploadTray } from "./UploadTray";
import { useOwnWidth } from "./use-own-width";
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
	 * Which pane of a split window this is ("Left pane", "Right pane"): the pane names itself to a screen reader and shows
	 * the name. Without it the browser is the whole window.
	 */
	paneLabel?: string;
	/**
	 * False where the host offers no switch between the places (a panel that follows its terminal): neither the Place select
	 * nor the places in More.
	 */
	placeSwitch?: boolean;
	/**
	 * For a machine's or a saved server's files in a window with a sidebar column: the column then lists this server's own
	 * places (with a machine marked as the open one), and calls this when one of them is opened. Without it the column lists
	 * the target's.
	 */
	onOwnPlace?: (path: string) => void;
	/** Adds the saved servers to the sidebar column, and calls this when another one is opened. */
	onServer?: (id: string) => void;
	/** Where the upload tray is drawn instead of the foot of the pane: the foot of the window, shared by the panes of a split. */
	traySlot?: HTMLElement | null;
	/**
	 * False for the pane of a split window that is not the active one: Ctrl/Cmd+Shift+G and Ctrl/Cmd+Shift+. from the
	 * window's body or its sidebar are the other pane's.
	 */
	keys?: boolean;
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
	placeSwitch = true,
	onOwnPlace,
	onServer,
	traySlot,
	keys = true,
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
	const target = useFilesTarget();
	const host = useAppHost();
	const wideFrame = useWideLayout();
	const box = useRef<HTMLDivElement>(null);
	const width = useOwnWidth(box);
	const layout = filesLayout({
		hosted: host !== null,
		wideFrame,
		slot: sidebarSlot !== undefined,
		width,
	});
	// A narrow app frame (a narrow window, the phone): the uploads are a bar that opens a sheet.
	const compact = layout.tray === "bar";
	const [treeOpen, setTreeOpen] = useState(false);
	// A browser that widens has its tree beside the list again: the sheet closes, and does not come back by itself.
	useEffect(() => {
		if (layout.tree !== "sheet") setTreeOpen(false);
	}, [layout.tree]);
	// A session that only watches (a machine's or a server's terminal): changes are offered but refused. `frozen` hides them
	// instead.
	const readOnly = target?.readOnly === true || frozen;
	// This server's own files: before a folder there changes, neod is asked who uses it. A machine or a saved server has
	// nothing of that kind to say.
	const mine = target === null || target === undefined;
	/** A path inside the root stays; any other goes to the root. */
	const confine = useCallback(
		(path: string) =>
			root === undefined || isWithin(path, root) ? path : root,
		[root],
	);
	const toast = useToast();
	const readOnlyText = frozen
		? (readOnlyNote ?? FROZEN_MESSAGE)
		: watchingMessage(target);
	const refuse = (what?: string) =>
		toast(what ?? readOnlyText, { kind: "info" });
	const queryClient = useQueryClient();
	const download = useDownload();
	const downloadZip = useArchiveDownload();
	const home = useFilesHome();
	// this server's own places, in their groups: Favorites are changed here
	const grouped = home.data?.favorites !== undefined;
	const favorites = useFavorites();
	const shares = useShareActions();
	// A share that is disconnected or does not answer is not asked about at all: a silent NAS would hang the question and
	// what waits behind it. It is judged by the share's state, so neod's own, which has no button, counts too.
	const blockedAt = useCallback(
		(path: string): FilePlace | undefined => {
			const share = target
				? undefined
				: home.data?.shares?.find(
						(s) => s.reason !== null && isWithin(path, s.path),
					);
			if (!share) return undefined;
			const place = home.data?.places.find((p) => p.path === share.path);
			return {
				id: "share",
				group: "system",
				kind: "yours",
				label: baseName(share.path),
				path: share.path,
				as: "neo",
				detach: null,
				...place,
				available: false,
				reason: share.reason,
			};
		},
		[target, home.data],
	);
	const why = (path: string) => {
		const place = blockedAt(path);
		return place && (place.reason ?? "Not available");
	};
	// What cannot be done on this place is not offered. A saved server can do none of it, also before it has said so.
	const capabilities =
		home.data?.capabilities ??
		(target?.kind === "server" ? BASICS_ONLY : EVERYTHING);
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
	const [goingTo, setGoingTo] = useState(false);
	// a move by drag that could break an app, while it is asked about
	const [asking, setAsking] = useState<{
		names: string[];
		to: string;
		question: string;
		go: () => void;
	}>();
	const [dragging, setDragging] = useState(false);
	const dirty = useRef(false);
	// In a machine or on a server each folder of the tree is a call over ssh: its tree stays folded until the person
	// unfolds it.
	const foldedTree = !mine;
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(
		() => new Set(foldedTree ? [] : ancestorsOf(start ?? "/")),
	);

	const blocked = current === undefined ? undefined : blockedAt(current);
	// a folder of a share waits for the places, which say whether it may be asked at all
	const waits =
		!target && home.isPending && current?.startsWith("/mnt/neo/") === true;
	const listing = useQuery({
		queryKey: api.listKey(current ?? ""),
		queryFn: () => api.list(current as string),
		enabled: current !== undefined && blocked === undefined && !waits,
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
	/**
	 * The folder on screen is asked first, and a home folder that failed and `then` only when the place answered it: a
	 * key it no longer takes is one failed sign-in for one click, not one for each folder.
	 */
	const askFirst = async (dir: string, then?: () => void) => {
		const queryKey = api.listKey(dir);
		await queryClient.refetchQueries({ queryKey, exact: true });
		const error = queryClient.getQueryState(queryKey)?.error;
		// also a "busy" listing that gave up because the place is down
		if (error && (api.refused(error) || api.down())) return;
		if (home.isError) void home.refetch();
		then?.();
	};
	/**
	 * "Refresh". Nothing else reads a machine's or a server's files again, so there it reads every folder on screen, the
	 * tree's too, and a home folder that failed.
	 */
	const refresh = (dir: string) => {
		if (mine) return void refreshDir(dir);
		changed.current?.();
		const shown = api.listKey(dir).join("\n");
		void askFirst(
			dir,
			() =>
				void queryClient.invalidateQueries({
					queryKey: api.key("list"),
					predicate: (query) => query.queryKey.join("\n") !== shown,
				}),
		);
	};
	// Zips that were just uploaded and not yet asked about (one question at a time). Folder uploads never ask.
	const [zips, setZips] = useState<{ dir: string; name: string }[]>([]);
	const uploads = useUploads({
		maxBytes: home.data?.maxUploadBytes,
		onSettled: (dir) => void refreshDir(dir),
		onDone: (upload) => {
			if (isZip(upload.name) && !readOnly && capabilities.extract)
				setZips((all) => [...all, upload]);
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
	useEffect(() => () => onUploadingChange?.(false), [onUploadingChange]);

	// The start folder is gone or unreadable: say so and show home instead (only before the person went anywhere).
	useEffect(() => {
		if (
			root !== undefined ||
			!listing.isError ||
			// no connection (a saved server, a machine): the folder is not gone, and the person stays where they are
			neoCode(listing.error) === "UNAVAILABLE" ||
			// a machine that was deleted, or whose access was taken back, under an open folder: it stays on screen
			(target?.kind === "machine" && listing.data !== undefined) ||
			navigated ||
			!home.data ||
			current === home.data.home
		)
			return;
		setNotice(
			`${current} could not be opened (${errorText(listing.error)}). Showing your home folder instead.`,
		);
		setCwd(home.data.home);
	}, [
		listing.isError,
		listing.error,
		listing.data,
		target,
		navigated,
		home.data,
		current,
		root,
	]);

	// The last folder this browser showed (and told its host about): an `initialPath` that differs from it was set by the
	// host (a folder opened onto this window), not echoed back from here.
	const reported = useRef<string | undefined>(initialPath);
	useEffect(() => {
		if (current) {
			// the way to the folder on screen is unfolded in a tree that is unfolded
			setExpanded((open) =>
				foldedTree && !open.has("/")
					? open
					: new Set([...open, ...ancestorsOf(current)]),
			);
			reported.current = current;
			onPathChange?.(current);
		}
	}, [current, onPathChange, foldedTree]);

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

	const copyPathOf = (path: string) =>
		void copyText(path).then((copied) =>
			toast(copied ? "Path copied" : "The path could not be copied", {
				kind: copied ? "success" : "warn",
			}),
		);

	const menuFor = (entry: FileEntry): MenuItem[] => {
		if (!current) return [];
		const path = joinPath(current, entry.name);
		const pick = (verb: "Move" | "Copy") =>
			readOnly
				? refuse()
				: setDialog({ kind: "pick", verb, names: [entry.name] });
		const run: Record<EntryCommand, () => void> = {
			open: () => open(entry),
			download: () => void download(path),
			downloadZip: () => void downloadZip(current, [entry.name]),
			info: () => setDialog({ kind: "info", entry }),
			extract: () =>
				readOnly ? refuse() : setDialog({ kind: "extract", entry }),
			move: () => pick("Move"),
			copy: () => pick("Copy"),
			rename: () => act("rename", entry),
			copyPath: () => copyPathOf(path),
			shareLink: () => onShareLink?.(path, entry),
			openInTerminal: () => onOpenInTerminal?.(path),
			delete: () => act("delete", entry),
			favorite: () => favorites.add([path]),
			unfavorite: () => favorite && favorites.remove(favorite),
		};
		const favorite = home.data?.favorites?.find((f) => f.path === path);
		// Home is a favorite that stays, and a stack's Files tab (`root`) offers none
		const favorable =
			grouped && root === undefined && !frozen && path !== home.data?.home;
		return entryActions(entry, {
			capabilities,
			frozen,
			readOnly,
			pinned: pinned(entry.name),
			shareLink: onShareLink !== undefined,
			openInTerminal: onOpenInTerminal !== undefined,
			favorite: favorable ? (favorite ? "remove" : "add") : undefined,
		}).map((row) => {
			if ("divider" in row) return row;
			const { command, ...item } = row;
			return { ...item, onSelect: run[command] };
		});
	};

	/** Unfolds the tree from its top to the folder on screen. */
	const unfoldTree = () =>
		setExpanded(
			(open) => new Set([...open, "/", ...ancestorsOf(current ?? "/")]),
		);

	const onToggle = (path: string) => {
		if (foldedTree && path === "/" && !expanded.has("/")) unfoldTree();
		else
			setExpanded((open) => {
				const next = new Set(open);
				if (next.has(path)) next.delete(path);
				else next.add(path);
				return next;
			});
	};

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
		names: readonly string[],
		onProgress: (n: number) => void,
	) => {
		if (!current) return [];
		const since = api.refusals();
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
			{
				onProgress: (done) => onProgress(done),
				refusal: () => api.refusedSince(since),
			},
		);
		await refreshDir(current);
		return results;
	};
	const moveOrCopy = async (
		verb: "Move" | "Copy",
		names: readonly string[],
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
		const since = api.refusals();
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
				refusal: () => api.refusedSince(since),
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
	/**
	 * Who uses what a drag is about to move: nothing happens until neod has said, or could not. Null: the person called the
	 * sign-in off.
	 */
	const askBeforeMove = async (paths: string[]) => {
		let waiting: { dismiss: () => void } | undefined;
		const timer = setTimeout(() => {
			waiting = toast(CHECKING, { kind: "busy" });
		}, 200);
		try {
			const info = await api.placeInfo(paths);
			return { question: answerFor(paths, "move", home.data, info) };
		} catch (error) {
			return isConfirmCancelled(error)
				? null
				: { question: answerFor(paths, "move", home.data, null) };
		} finally {
			clearTimeout(timer);
			waiting?.dismiss();
		}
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
			toTarget: dragTargetOf(target),
			canCopy: capabilities.copy,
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
		// nothing is written below the mount point of a share that is not there
		const gone = why(to);
		if (gone !== undefined) {
			toast(`${to}: ${gone}.`, { kind: "warn" });
			return;
		}
		const verb = decision.kind === "copy" ? "Copy" : "Move";
		const past = decision.kind === "copy" ? "Copied" : "Moved";
		// The ticks that follow the result are those of the pane the rows came from, when this is that pane (another pane
		// drops its own ticked rows when its list is read again). Asked now: the drag is over before the batch is.
		const here = drag.pane === paneId;
		const run = async (names: readonly string[]) => {
			const results = await moveOrCopy(verb, names, to, () => {}, payload.dir);
			const first = results.find((r) => !r.ok);
			if (!first) {
				if (here) settleBatch(past, results);
				else toast(summarize(past, results), { kind: "success" });
				return;
			}
			const held = results.filter((r) => r.refused).map((r) => r.name);
			// Say why, once: the first refusal is usually the reason for the others too.
			toast(`${summarize(past, results)}. ${first.name}: ${first.error}`, {
				kind: "warn",
				...(held.length > 0
					? { action: { label: "Try again", onClick: () => void run(held) } }
					: {}),
			});
			if (!here) return;
			setChecked({
				names: new Set(results.filter((r) => !r.ok).map((r) => r.name)),
				anchor: first.name,
			});
			setSelected(null);
		};
		let question: string | undefined;
		// a copy changes nothing. Another computer's folders are not neod's to know: a server's are not asked about, a
		// machine's only by where they lie
		const moved = payload.names.map((name) => joinPath(payload.dir, name));
		if (decision.kind !== "copy" && mine) {
			const asked = await askBeforeMove(moved);
			if (asked === null) return;
			question = asked.question;
		} else if (decision.kind !== "copy" && target?.kind === "machine") {
			question = machineQuestion(moved, home.data?.home, target.machine);
		}
		if (question === undefined) await run(payload.names);
		else
			setAsking({
				names: payload.names,
				to,
				question,
				go: () => void run(payload.names),
			});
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
			startDrag({
				pane: paneId,
				dir: current,
				names,
				folders: target
					? undefined
					: names.flatMap((name) => {
							const dragged = byName.get(name);
							return dragged && isFolder(dragged)
								? [joinPath(current, name)]
								: [];
						}),
			});
			event.dataTransfer.effectAllowed = "copyMove";
			event.dataTransfer.setData(
				MOVE_TYPE,
				encodeMove({
					target: dragTargetOf(target),
					session: target?.kind === "server" ? target.sessionId : undefined,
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
		if (blocked) {
			toast(`${why(current)}.`, { kind: "warn" });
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

	const toggleHidden = useCallback(
		(show: boolean) => {
			setShowHidden(show);
			toast(show ? "Hidden files are shown" : "Hidden files are hidden", {
				kind: "info",
			});
		},
		[setShowHidden, toast],
	);
	// Ctrl/Cmd+Shift+G and Ctrl/Cmd+Shift+. belong to the browser the person is at: the focus in it or in its sidebar, or,
	// in the focused window, on what is around it (the window's body after a click on the title bar). A terminal and a text
	// field keep every key.
	const win = useWindow();
	const onKey = useRef<(event: KeyboardEvent) => void>(() => {});
	onKey.current = (event) => {
		const shortcut = filesShortcut(event, detectPlatform() === "mac");
		const at = event.target as Node;
		const own = box.current;
		if (!shortcut || !own || own.closest("[hidden], [inert]")) return;
		if (isTyping(at) || inTerminal(at)) return;
		const within = own.contains(at);
		const beside =
			keys &&
			(sidebarSlot?.contains(at) === true ||
				(at.contains(own) && win?.focused !== false));
		if (!within && !beside) return;
		event.preventDefault();
		if (shortcut === "hidden") toggleHidden(!showHidden);
		else if (current !== undefined) setGoingTo(true);
	};
	useEffect(() => {
		const listen = (event: KeyboardEvent) => onKey.current(event);
		document.addEventListener("keydown", listen);
		return () => document.removeEventListener("keydown", listen);
	}, []);

	// What the folder shown is, outside the owner's own places.
	const badge =
		current === undefined ? undefined : badgeFor(current, home.data);
	const marked =
		current === undefined ? undefined : markFor(current, home.data?.managed);
	const managed = home.data?.managed;
	const markOf =
		managed && current !== undefined
			? (entry: FileEntry) =>
					managed.find((f) => f.path === joinPath(current, entry.name))?.text
			: undefined;
	// the question before the rename, delete or move the open dialog is about to do
	const changing = ((): { verb: ChangeVerb; names: string[] } | undefined => {
		switch (dialog?.kind) {
			case "rename":
			case "delete":
				return { verb: dialog.kind, names: [dialog.entry.name] };
			case "bulkDelete":
				return { verb: "delete", names: dialog.names };
			case "pick":
				return dialog.verb === "Move"
					? { verb: "move", names: dialog.names }
					: undefined;
			default:
				return undefined;
		}
	})();
	const question = useQuestion(
		api,
		home.data,
		changing?.verb,
		mine && current !== undefined
			? changing?.names.map((name) => joinPath(current, name))
			: undefined,
	);
	// in a machine there is nothing to check: the question is about leaving its home folder
	const warning =
		target?.kind === "machine" && changing && current !== undefined
			? machineQuestion(
					changing.names.map((name) => joinPath(current, name)),
					home.data?.home,
					target.machine,
				)
			: question.warning;

	// Names the server holds that cannot be shown: said under a list, and where there is no list.
	const skipped = listing.data?.skipped
		? `${listing.data.skipped.toLocaleString()} ${listing.data.skipped === 1 ? "item has a name" : "items have names"} that cannot be shown here.`
		: undefined;

	const listError =
		listing.isError &&
		(root !== undefined ||
			neoCode(listing.error) === "UNAVAILABLE" ||
			navigated ||
			!home.data ||
			current === home.data.home)
			? listing.error
			: null;

	// On a compact frame an open file is a screen of its own (the navigation bar's back returns to the folder): the folder's
	// toolbar and notices are not drawn over it. They stay mounted, so a running upload or an open menu is not lost.
	const editorScreen = layout.editorScreen && editing !== null;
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
			blocked={(path) => blockedAt(path) !== undefined}
			draggable={!target}
			// a machine's and a server's tree asks one level at a time, and nothing until the folder on screen was answered
			inTurn={!mine}
			hold={
				!mine &&
				(listing.isPending || (listing.isError && api.refused(listing.error)))
			}
		/>
	);

	// The folder's actions are not offered while a file is open in the editor (P-72): they would act on the folder behind it.
	const folderActions = editing === null;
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
		// The machine or server cannot be reached, or the machine cannot run the helper (no Node.js there): the server says what
		// to do.
		content = (
			<FolderState
				state="error"
				title={
					target
						? `Cannot open the files of ${nameOf(target)}`
						: "Cannot open the files"
				}
				text={errorText(home.error)}
				actions={
					<Button icon="refresh" onClick={() => void home.refetch()}>
						Try again
					</Button>
				}
			/>
		);
	} else if (blocked) {
		const gone = blocked.reason === "Disconnected";
		content = (
			<FolderState
				state="error"
				title={
					gone
						? "This share is disconnected"
						: blocked.reason === "The NAS does not answer"
							? `${blocked.label} does not answer`
							: `Cannot open ${blocked.label}`
				}
				text={
					gone
						? "Connect it to see its files."
						: blocked.reason === "The NAS does not answer"
							? "The NAS has not replied. The other places work as usual."
							: `${blocked.reason ?? "Not available"}. The other places work as usual.`
				}
				actions={
					blocked.detach?.connected === false ? (
						<Button
							icon="plug"
							loading={shares.busy !== undefined}
							disabled={shares.refused !== null}
							disabledReason={shares.refused ?? undefined}
							onClick={() => void shares.connect(blocked)}
						>
							Connect
						</Button>
					) : (
						<Button
							icon="refresh"
							loading={shares.busy !== undefined}
							onClick={() => void shares.recheck(blocked.path)}
						>
							Try again
						</Button>
					)
				}
			/>
		);
	} else if (current === undefined || listing.isPending) {
		content = <FolderState state="loading" />;
	} else if (listError) {
		const code = neoCode(listError);
		content = (
			<FolderState
				state="error"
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
						<Button
							icon="refresh"
							// the home folder failed with it: without it there is no Home, no places and no upload limit
							onClick={() => void askFirst(current)}
						>
							Try again
						</Button>
					</>
				}
			/>
		);
	} else if (visible.length === 0) {
		content = (
			<FolderState
				state="empty"
				title={skipped ? "Nothing to show here" : "This folder is empty"}
				text={
					skipped
						? skipped
						: hiddenCount > 0
							? `${hiddenCount} hidden ${hiddenCount === 1 ? "item is" : "items are"} not shown.`
							: frozen
								? "There are no files here."
								: "Drop files here to upload them, or create a file or folder."
				}
				actions={
					hiddenCount > 0 ? (
						<Button icon="eye" onClick={() => toggleHidden(true)}>
							Show hidden files
						</Button>
					) : undefined
				}
			/>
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
					markOf={markOf}
				/>
				{listing.data?.truncated ? (
					<p className="fb-note">
						Only the first {listing.data.entries.length.toLocaleString()}{" "}
						entries are shown.
					</p>
				) : null}
				{skipped ? <p className="fb-note">{skipped}</p> : null}
			</div>
		);
	}

	return (
		<div ref={box} className={clsx("fb", className)}>
			<FilesToolbar
				layout={layout}
				hidden={editorScreen}
				paneLabel={paneLabel}
				places={placeSwitch ? places : []}
				grouped={grouped}
				current={current}
				root={root}
				rootLabel={rootLabel}
				onOpen={go}
				onRefresh={refresh}
				crumbDrag={crumbDrag}
				goToField={
					goingTo && current !== undefined ? (
						<GoToFolder
							current={current}
							home={home.data?.home ?? "/"}
							root={root}
							showHidden={showHidden}
							api={api}
							why={why}
							onGo={(path) => {
								setGoingTo(false);
								go(path);
							}}
							onClose={() => setGoingTo(false)}
						/>
					) : undefined
				}
				onGoTo={() => setGoingTo(true)}
				mark={
					marked
						? { name: baseName(marked.path) || "/", text: marked.text }
						: undefined
				}
				badge={badge}
				onCopyPath={() => current !== undefined && copyPathOf(current)}
				onShowTree={() => {
					// asking for a tree that is folded from the top is unfolding it; what the person folded since stays folded
					if (foldedTree && !expanded.has("/")) unfoldTree();
					setTreeOpen(true);
				}}
				folderActions={folderActions}
				showHidden={showHidden}
				onShowHidden={toggleHidden}
				onOpenInTerminal={onOpenInTerminal}
				barExtra={barExtra}
				frozen={frozen}
				readOnly={readOnly}
				failed={listing.isError || blocked !== undefined}
				selectMode={selectMode}
				onToggleSelect={toggleSelect}
				onNew={(type) => setDialog({ kind: "new", type })}
				onUploadFiles={(files, dir) => uploads.add(files, dir)}
				onUploadFolder={(files, dir) => {
					const limits = planLimits(
						home.data?.maxUploadBytes ?? FILES.DEFAULT_MAX_UPLOAD_BYTES,
					);
					folders.add(planFromPicked(files, limits), dir);
				}}
			/>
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
					zip={capabilities.zip}
					copy={capabilities.copy}
					onDownload={downloadTicked}
					onMove={() => askBulk("Move")}
					onCopy={() => askBulk("Copy")}
					onDelete={() => askBulk("delete")}
					onClear={() => setChecked(NOTHING)}
				/>
			) : null}
			<div className="fb-main">
				{layout.tree === "side" ? (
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
							{target && onOwnPlace ? (
								<OwnPlacesNav onOpen={onOwnPlace} />
							) : places.length > 1 && root === undefined ? (
								<PlacesSidebar current={current} onOpen={go} />
							) : null}
							{root === undefined ? (
								<MachinesNav
									onCurrent={() => home.data && go(home.data.home)}
								/>
							) : null}
							{onServer && root === undefined ? (
								<ServersNav
									current={
										target?.kind === "server" ? target.serverId : undefined
									}
									onOpen={(id) => {
										if (target?.kind === "server" && target.serverId === id) {
											if (home.data) go(home.data.home);
										} else onServer(id);
									}}
								/>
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
			{layout.tree === "sheet" ? (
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
					subtitle={current && joinPath(current, dialog.entry.name)}
					label="New name"
					initial={dialog.entry.name}
					submitLabel="Rename"
					taken={takenNames}
					warning={warning}
					checking={question.checking}
					onSubmit={(name) => renameItem(dialog.entry, name)}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog?.kind === "delete" && current ? (
				<DeleteDialog
					entry={dialog.entry}
					path={joinPath(current, dialog.entry.name)}
					api={api}
					warning={warning}
					checking={question.checking}
					onConfirm={(recursive) => deleteItem(dialog.entry, recursive)}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog?.kind === "bulkDelete" && current ? (
				<BulkDeleteDialog
					names={dialog.names}
					entries={byName}
					warning={warning}
					checking={question.checking}
					onConfirm={deleteTicked}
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
					grouped={grouped}
					why={why}
					warning={warning}
					checking={question.checking}
					home={home.data?.home}
					root={root}
					rootLabel={rootLabel}
					onSubmit={(to, names, onProgress) =>
						moveOrCopy(dialog.verb, names, to, onProgress)
					}
					onClose={(results) => {
						setDialog(null);
						settleBatch(dialog.verb === "Move" ? "Moved" : "Copied", results);
					}}
				/>
			) : null}
			{asking ? (
				<Modal
					open
					onOpenChange={(open) => !open && setAsking(undefined)}
					title={
						asking.names.length === 1
							? `Move “${asking.names[0]}”?`
							: `Move ${asking.names.length} items?`
					}
					subtitle={`to ${asking.to}`}
					size="sm"
					footer={
						<>
							<Button onClick={() => setAsking(undefined)}>Cancel</Button>
							<Button
								variant="primary"
								onClick={() => {
									setAsking(undefined);
									asking.go();
								}}
							>
								Move anyway
							</Button>
						</>
					}
				>
					<Question text={asking.question} />
				</Modal>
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
					folderSize={capabilities.folderSize}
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
