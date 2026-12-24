import type { NoteNode } from "@neo/shared";
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/icons";
import { DONE, type GoState } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { moveFocusOnArrows } from "@/features/native/AppSidebar";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { errorText } from "@/features/settings/format";
import { useWindow } from "@/lib/window";
import { getDeviceLabel } from "./device";
import { MoveDialog, TitleDialog } from "./dialogs";
import type { CollabState, SocketLike } from "./editor/collab";
import type { Peer } from "./editor/peers";
import { LazyNoteEditor } from "./NoteEditorLazy";
import { PresenceChips } from "./PresenceChips";
import {
	type NotesApi,
	NotesApiContext,
	useNotesApi,
	useNotesMutations,
	useNotesSearch,
	useNotesStatus,
	useNotesTree,
} from "./queries";
import { ResultsList } from "./ResultsList";
import { SearchBox } from "./SearchBox";
import { SettingsDialog } from "./SettingsDialog";
import { StatusLine } from "./StatusLine";
import { useNotesSidebarSlot } from "./sidebar-slot";
import { TagEditor, TagFilter } from "./TagBar";
import { TrashView } from "./TrashView";
import { TreeSidebar } from "./TreeSidebar";
import { allTags, ancestorsOf, isWithin, pathLabel, trashRoots } from "./tree";
import "./notes.css";

const LAST_KEY = "neo.notes.last-open";

const readLast = (): string | null => {
	try {
		return localStorage.getItem(LAST_KEY);
	} catch {
		return null;
	}
};
const writeLast = (id: string | null) => {
	try {
		if (id) localStorage.setItem(LAST_KEY, id);
		else localStorage.removeItem(LAST_KEY);
	} catch {
		// Not remembered; nothing else depends on it.
	}
};

type Dialogs =
	| { kind: "create"; type: "folder" | "page"; parentId: string | null }
	| { kind: "rename"; node: NoteNode }
	| { kind: "move"; node: NoteNode }
	| { kind: "delete"; node: NoteNode }
	| null;

export type NotesAppProps = {
	/** The open page when the host owns that (a deep link `/notes/<id>`); leave out to let the app remember it. */
	noteId?: string | null;
	/** Told when the person opens or closes a page. */
	onOpenNote?: (id: string | null, state?: GoState) => void;
	/** Replaces the tRPC-backed API (tests). */
	api?: NotesApi;
	/** Replaces the browser WebSocket for the editor (tests). */
	createSocket?: (url: string) => SocketLike;
	/** Replaces the clock (tests). */
	now?: () => number;
};

/** The Notes app: a tree of folders and pages with tags, search, the trash, and the editor of the open page. */
/**
 * The page this window just made. The route change that opens it can mount the app again, which drops component state, so the
 * id is kept here until the window shows another page (then the cursor is not put in a page that is only being opened).
 */
let madeHere: string | null = null;

export function NotesApp({ api, ...props }: NotesAppProps) {
	const inherited = useNotesApi();
	return (
		<NotesApiContext.Provider value={api ?? inherited}>
			<NotesShell {...props} />
		</NotesApiContext.Provider>
	);
}

function NotesShell({
	noteId,
	onOpenNote,
	createSocket,
	now,
}: Omit<NotesAppProps, "api">) {
	const toast = useToast();
	const clock = now ?? Date.now;
	const tree = useNotesTree();
	const status = useNotesStatus();
	const mutations = useNotesMutations();
	const nodes = useMemo(() => tree.data ?? [], [tree.data]);

	const [own, setOwn] = useState<string | null>(null);
	const selectedId = noteId !== undefined ? noteId : own;
	const [view, setView] = useState<"notes" | "trash">("notes");
	const [query, setQuery] = useState("");
	const [tag, setTag] = useState<string | undefined>();
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const [dialog, setDialog] = useState<Dialogs>(null);
	// A narrow box shows the page when the address names one (a deep link, a reload), the list otherwise.
	const [paneState, setPane] = useState<"tree" | "note">(
		noteId ? "note" : "tree",
	);
	// In a native app the address decides: `/notes/<id>` is a screen pushed on the list, and the way back is up to `/notes`.
	const host = useAppHost();
	const win = useWindow();
	const wide = useWideLayout();
	const slot = useNotesSidebarSlot(win?.id);
	const pane = host ? (noteId ? "note" : "tree") : paneState;
	// The page that was just made: its editor puts the cursor in the page when it opens.
	const [justMade, setJustMade] = useState<string | null>(null);
	const [live, setLive] = useState<CollabState | null>(null);
	const [peers, setPeers] = useState<Peer[]>([]);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [label, setLabel] = useState(getDeviceLabel);

	const search = useNotesSearch(query, tag);
	const searching = query.trim() !== "" || tag !== undefined;

	const open = useCallback(
		(id: string | null, state?: GoState) => {
			setOwn(id);
			writeLast(id);
			if (id) setPane("note");
			if (state) onOpenNote?.(id, state);
			else onOpenNote?.(id);
		},
		[onOpenNote],
	);

	useEffect(() => {
		if (noteId) setPane("note");
	}, [noteId]);

	useEffect(() => {
		if (noteId !== madeHere) madeHere = null;
	}, [noteId]);

	// The last page of this browser comes back on its own, once the tree is there (not over a deep link or a choice).
	const [restored, setRestored] = useState(false);
	useEffect(() => {
		if (restored || !tree.data) return;
		setRestored(true);
		if (noteId !== undefined || selectedId) return;
		const last = readLast();
		const found = last ? tree.data.find((n) => n.id === last) : undefined;
		if (found && found.kind === "page" && found.trashedAt === null) {
			setOwn(found.id);
			setPane("note");
		}
	}, [restored, tree.data, noteId, selectedId]);

	// Folders above the open page are open in the tree.
	useEffect(() => {
		if (!selectedId) return;
		const above = ancestorsOf(nodes, selectedId).map((n) => n.id);
		if (above.length === 0) return;
		setExpanded((current) =>
			above.every((id) => current.has(id))
				? current
				: new Set([...current, ...above]),
		);
	}, [selectedId, nodes]);

	const selected = selectedId
		? nodes.find((n) => n.id === selectedId)
		: undefined;
	const livePage =
		selected && selected.kind === "page" && selected.trashedAt === null
			? selected
			: undefined;
	// What a new item is created inside: the open folder, or the folder of the open page.
	const createParent =
		selected && selected.trashedAt === null
			? selected.kind === "folder"
				? selected.id
				: selected.parentId
			: null;

	// In a native app the screen has a title: the open page's on a screen of its own (compact, phone), the app's otherwise.
	useScreen(
		host
			? {
					title:
						livePage && pane === "note" && !wide ? livePage.title : "Notes",
				}
			: null,
	);

	const notify = useCallback(
		(message: string, kind: "error" | "info" | "success") =>
			toast(message, { kind }),
		[toast],
	);
	const problem = useCallback(
		(message: string) => toast(message, { kind: "error" }),
		[toast],
	);

	const toggle = useCallback((id: string, force?: boolean) => {
		setExpanded((current) => {
			const next = new Set(current);
			const want = force ?? !next.has(id);
			if (want) next.add(id);
			else next.delete(id);
			return next;
		});
	}, []);

	const trash = useCallback(
		async (node: NoteNode) => {
			try {
				await mutations.trash.mutateAsync(node.id);
			} catch {
				// The tree is back as it was and the toast of the mutation said why.
				return;
			}
			if (selectedId && isWithin(nodes, selectedId, node.id)) open(null, DONE);
			toast(`"${node.title}" moved to the trash`, {
				kind: "success",
				action: {
					label: "Undo",
					onClick: () => mutations.restore.mutate(node.id),
				},
			});
		},
		[mutations.trash, mutations.restore, selectedId, nodes, open, toast],
	);

	const restore = useCallback(
		async (node: NoteNode) => {
			try {
				await mutations.restore.mutateAsync(node.id);
				toast(`"${node.title}" restored`, { kind: "success" });
			} catch {
				// The mutation's own toast said why.
			}
		},
		[mutations.restore, toast],
	);

	const empty = !tree.isPending && nodes.every((n) => n.trashedAt !== null);
	const trashCount = trashRoots(nodes).length;
	const tags = useMemo(() => allTags(nodes), [nodes]);

	// What the sidebar holds: search, New page / New folder, tag filter, the tree (or results, or the trash), Views.
	const panel = (
		<>
			<SearchBox onSearch={setQuery} value={query} />
			<div className="nt-actions">
				<Button
					icon="plus"
					onClick={() =>
						setDialog({
							kind: "create",
							type: "page",
							parentId: createParent,
						})
					}
					size="sm"
					variant="primary"
				>
					New page
				</Button>
				<Button
					icon="folder"
					onClick={() =>
						setDialog({
							kind: "create",
							type: "folder",
							parentId: createParent,
						})
					}
					size="sm"
				>
					New folder
				</Button>
			</div>
			<TagFilter active={tag} onChange={setTag} tags={tags} />
			<div className="nt-side-body scroll-thin">
				{tree.isError ? (
					<Banner
						action={
							<RetryButton
								loading={tree.isFetching}
								onClick={() => void tree.refetch()}
							/>
						}
						kind="error"
						title="Could not load the notes"
					>
						{errorText(tree.error)}
					</Banner>
				) : tree.isPending ? (
					<Skeleton kind="rows" lines={4} />
				) : searching ? (
					<ResultsList
						error={search.isError ? errorText(search.error) : undefined}
						loading={search.isPending}
						nodes={nodes}
						onOpen={(node) => {
							if (node.kind === "folder") {
								setQuery("");
								setTag(undefined);
								toggle(node.id, true);
							} else open(node.id);
						}}
						results={search.data}
						selectedId={selectedId}
					/>
				) : view === "trash" ? (
					<TrashView
						nodes={nodes}
						now={clock()}
						onDelete={(node) => setDialog({ kind: "delete", node })}
						onRestore={restore}
					/>
				) : empty ? (
					<Empty
						icon="file-text"
						text="Notes are pages in folders, with tags. Several of your devices can edit the same page at once. Start with New page above."
						title="No notes yet"
					/>
				) : (
					<TreeSidebar
						actions={{
							onOpen: open,
							onCreate: (type, parentId) =>
								setDialog({ kind: "create", type, parentId }),
							onRename: (node) => setDialog({ kind: "rename", node }),
							onMoveTo: (node) => setDialog({ kind: "move", node }),
							onTrash: trash,
							onMove: (input) => mutations.move.mutate(input),
						}}
						expanded={expanded}
						nodes={nodes}
						onProblem={problem}
						onToggle={toggle}
						selectedId={selectedId}
					/>
				)}
			</div>
			{/* Notes, Trash and the settings are rows of the sidebar like those of every app (the shared `nv-*` row and focus styles). */}
			<nav
				aria-label="Views"
				className="nx-nav nt-views"
				onKeyDown={(event) => moveFocusOnArrows(event.currentTarget, event)}
			>
				<button
					aria-pressed={view === "notes"}
					className={clsx("nv-i", view === "notes" && "on")}
					data-nx-focus
					onClick={() => setView("notes")}
					type="button"
				>
					<span className="nv-l">
						<Icon name="file-text" />
					</span>
					<span className="nv-t">Notes</span>
				</button>
				<button
					aria-pressed={view === "trash"}
					className={clsx("nv-i", view === "trash" && "on")}
					data-nx-focus
					onClick={() => setView("trash")}
					type="button"
				>
					<span className="nv-l">
						<Icon name="trash" />
					</span>
					<span className="nv-t">Trash</span>
					{trashCount > 0 ? <em>{trashCount}</em> : null}
				</button>
				<button
					className="nv-i"
					data-nx-focus
					onClick={() => setSettingsOpen(true)}
					type="button"
				>
					<span className="nv-l">
						<Icon name="settings" />
					</span>
					<span className="nv-t">Notes settings</span>
				</button>
			</nav>
		</>
	);

	// A native app frame has a sidebar column of its own on a wide frame: the tree goes there (and only there). In the classic
	// layout, in plain tests and on a compact frame the tree is the app's own first pane, beside the page or instead of it.
	const inSidebarColumn = host !== null && wide;
	const sidebar = inSidebarColumn ? (
		slot ? (
			createPortal(panel, slot)
		) : null
	) : (
		<aside aria-label="Notes sidebar" className="nt-side">
			{panel}
		</aside>
	);

	return (
		<div className="nt-box">
			<div
				className="nt"
				data-pane={pane}
				data-native={host === null ? undefined : wide ? "wide" : "compact"}
			>
				{sidebar}

				<div className="nt-main">
					{livePage ? (
						<>
							<header className="nt-head">
								{host?.kind === "phone" ? null : (
									<Button
										aria-label="Back to the list"
										className="nt-back"
										icon="arrow-left"
										iconOnly
										onClick={() => (host ? host.back() : setPane("tree"))}
										size="sm"
										variant="ghost"
									/>
								)}
								<div className="nt-titlerow">
									<div className="nt-heading">
										<h1 className="nt-name truncate">{livePage.title}</h1>
										{livePage.parentId ? (
											<div className="dim t11 truncate">
												{pathLabel(nodes, livePage.id)}
											</div>
										) : null}
									</div>
									<TagEditor
										onChange={(next) =>
											mutations.setTags.mutateAsync({
												id: livePage.id,
												tags: next,
											})
										}
										suggestions={tags.map((t) => t.tag)}
										tags={livePage.tags}
									/>
								</div>
								<PresenceChips peers={peers} />
								{host?.kind === "phone" ? null : (
									<Button
										aria-label="Full width"
										aria-pressed={livePage.fullWidth}
										className="nt-width"
										icon="move-horizontal"
										iconOnly
										onClick={() =>
											mutations.setWidth.mutate({
												id: livePage.id,
												fullWidth: !livePage.fullWidth,
											})
										}
										size="sm"
										title="Full width"
										variant="ghost"
									/>
								)}
								<Button
									aria-label="Rename"
									icon="edit"
									iconOnly
									onClick={() => setDialog({ kind: "rename", node: livePage })}
									size="sm"
									variant="ghost"
								/>
							</header>
							<div className="nt-editor">
								<LazyNoteEditor
									autoFocus={
										livePage.id === justMade || livePage.id === madeHere
									}
									createSocket={createSocket}
									fullWidth={livePage.fullWidth}
									key={livePage.id}
									label={label}
									noteId={livePage.id}
									notify={notify}
									onPeers={setPeers}
									onState={setLive}
								/>
							</div>
						</>
					) : selected && selected.trashedAt !== null ? (
						<div className="nt-blank">
							<Empty
								actions={
									<Button
										onClick={() => void restore(selected)}
										variant="primary"
									>
										Restore
									</Button>
								}
								icon="trash"
								text="Restore it to read and edit it again."
								title="This note is in the trash"
							/>
						</div>
					) : selected && selected.kind === "folder" ? (
						<div className="nt-blank">
							<Empty
								actions={
									<Button
										icon="plus"
										onClick={() =>
											setDialog({
												kind: "create",
												type: "page",
												parentId: selected.id,
											})
										}
										variant="primary"
									>
										New page in this folder
									</Button>
								}
								icon="folder"
								title={selected.title}
							/>
						</div>
					) : selectedId && !tree.isPending ? (
						<div className="nt-blank">
							<Empty
								icon="file-text"
								text="It may have been deleted."
								title="This note no longer exists"
							/>
						</div>
					) : (
						<div className="nt-blank">
							<Empty
								icon="file-text"
								text="Choose a page in the list, or create one."
								title="No page open"
							/>
						</div>
					)}
					<StatusLine
						compact={host?.kind === "phone"}
						failed={status.isError}
						live={livePage ? live : null}
						now={clock()}
						status={status.data}
					/>
				</div>

				{settingsOpen ? (
					<SettingsDialog
						onClose={() => setSettingsOpen(false)}
						onLabel={setLabel}
					/>
				) : null}
				{dialog?.kind === "create" ? (
					<TitleDialog
						onClose={() => setDialog(null)}
						onSubmit={async (title) => {
							const created = await mutations.create.mutateAsync({
								parentId: dialog.parentId,
								kind: dialog.type,
								title,
							});
							if (dialog.parentId) toggle(dialog.parentId, true);
							if (created.kind === "page") {
								setJustMade(created.id);
								madeHere = created.id;
								open(created.id);
							} else toggle(created.id, true);
						}}
						submitLabel="Create"
						title={dialog.type === "folder" ? "New folder" : "New page"}
					/>
				) : null}
				{dialog?.kind === "rename" ? (
					<TitleDialog
						initial={dialog.node.title}
						onClose={() => setDialog(null)}
						onSubmit={async (title) =>
							// At once: the tree shows the new title, a refusal puts the old one back with a toast.
							mutations.rename.mutate({ id: dialog.node.id, title })
						}
						submitLabel="Rename"
						title={
							dialog.node.kind === "folder" ? "Rename folder" : "Rename page"
						}
					/>
				) : null}
				{dialog?.kind === "move" ? (
					<MoveDialog
						node={dialog.node}
						nodes={nodes}
						onClose={() => setDialog(null)}
						onSubmit={async (parentId) => {
							mutations.move.mutate({
								id: dialog.node.id,
								parentId,
								index: Number.MAX_SAFE_INTEGER,
							});
							if (parentId) toggle(parentId, true);
						}}
					/>
				) : null}
				<ConfirmDialog
					confirmLabel="Delete page"
					danger
					message={
						dialog?.kind === "delete"
							? `"${dialog.node.title}" and everything in it, with its text and tags, will be removed for good. This cannot be undone.`
							: ""
					}
					onConfirm={async () => {
						if (dialog?.kind !== "delete") return;
						const { node } = dialog;
						await mutations.deleteForever.mutateAsync(node.id);
						toast(`"${node.title}" deleted`, { kind: "success" });
					}}
					onOpenChange={(next) => !next && setDialog(null)}
					open={dialog?.kind === "delete"}
					title="Delete forever?"
				/>
			</div>
		</div>
	);
}
