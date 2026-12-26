import type { NoteNode } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/icons";
import { DONE, type GoState } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Menu } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { MemoryNoteScope } from "@/features/memory/pages/MemoryNoteScope";
import { MemoryFolder, useMemoryTree } from "@/features/memory/pages/tree";
import { moveFocusOnArrows } from "@/features/native/AppSidebar";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { errorText } from "@/features/settings/format";
import { useWindow } from "@/lib/window";
import { NotesBlockContext } from "./db/block-host";
import { DatabasePage } from "./db/DatabasePage";
import type { HistoryView } from "./db/HistoryDialog";
import { NewDatabaseDialog } from "./db/NewDatabaseDialog";
import { useForgetKept } from "./db/useForgetKept";
import { getDeviceLabel } from "./device";
import { MoveDialog, TitleDialog } from "./dialogs";
import type { LiveState, SocketLike } from "./editor/collab";
import type { Peer } from "./editor/peers";
import { setPlace } from "./editor/unsent";
import { LinkedFrom } from "./mentions/LinkedFrom";
import { NotesLiveScope } from "./mentions/scope";
import { LazyNoteEditor } from "./NoteEditorLazy";
import { PresenceChips } from "./PresenceChips";
import {
	type NotesApi,
	NotesApiContext,
	treeKey,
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
import { UnsentNotice } from "./UnsentNotice";
import { deleteMessage, useDoomedVersions } from "./versions/delete-question";
import { History } from "./versions/History";
import type { PageNow } from "./versions/model";
import { useNarrow } from "./versions/use-narrow";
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
	| { kind: "database"; parentId: string | null }
	| { kind: "rename"; node: NoteNode }
	| { kind: "move"; node: NoteNode }
	| { kind: "delete"; node: NoteNode }
	| null;

export type NotesAppProps = {
	/** An entry of the open database, named by the address: it opens in the panel. */
	entry?: string;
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

/** The trashed page whose versions were asked for: opening it can mount the app again, as above. */
let historyHere: string | null = null;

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
	entry,
	onOpenNote,
	createSocket,
	now,
}: Omit<NotesAppProps, "api">) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const clock = now ?? Date.now;
	const tree = useNotesTree();
	const status = useNotesStatus();
	// Which Notes this is: text kept on this device is only sent, and shown, to the one it was typed into.
	const place = status.data?.place;
	useEffect(() => {
		if (place) setPlace(place);
	}, [place]);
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
	const [live, setLive] = useState<LiveState | null>(null);
	const [peers, setPeers] = useState<Peer[]>([]);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [label, setLabel] = useState(getDeviceLabel);
	// which folder of the tree is Memory's, and which of its pages have something to look at
	const memoryTree = useMemoryTree();
	// "Version history" of one page; `versionId` null: no version chosen.
	const [history, setHistory] = useState<{
		noteId: string;
		versionId: string | null;
	} | null>(() =>
		historyHere && historyHere === noteId
			? { noteId: historyHere, versionId: null }
			: null,
	);
	const [pageNow, setPageNow] = useState<PageNow | null>(null);
	// The history of a database (its columns and views, its deleted entries): another one than a page's.
	const [databaseHistory, setDatabaseHistory] = useState<{
		id: string;
		view: HistoryView;
	} | null>(null);
	const readOnly = useAccess()?.levels?.notes === "view";
	const main = useRef<HTMLDivElement>(null);
	const narrow = useNarrow(main);
	const menuButton = useRef<HTMLButtonElement>(null);
	// The menu gives the focus back to its button when it closes: not when it just opened the history.
	const openedHistory = useRef(false);

	const search = useNotesSearch(query, tag);
	const searching = query.trim() !== "" || tag !== undefined;

	const open = useCallback(
		(id: string | null, state?: GoState) => {
			setOwn(id);
			const of = queryClient
				.getQueryData<NoteNode[]>(treeKey)
				?.find((n) => n.id === id)?.entryOf;
			writeLast(of ?? id);
			if (id) setPane("note");
			if (state) onOpenNote?.(id, state);
			else onOpenNote?.(id);
		},
		[onOpenNote, queryClient],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: an entry named by the address shows the page too
	useEffect(() => {
		if (noteId) setPane("note");
	}, [noteId, entry]);

	useEffect(() => {
		if (noteId !== madeHere) madeHere = null;
		if (noteId !== historyHere) historyHere = null;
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

	useForgetKept(tree.isSuccess ? tree.data : undefined);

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

	const named = selectedId ? nodes.find((n) => n.id === selectedId) : undefined;
	// The page of a database's entry is not shown on its own: its database is, with the entry in the panel.
	const entryPage = named?.entryOf ? named : undefined;
	const databaseOfEntry = entryPage
		? nodes.find((n) => n.id === entryPage.entryOf)
		: undefined;
	const selected = entryPage ? databaseOfEntry : named;
	const linked = useMemo(
		() => entryPage && { pageId: entryPage.id, title: entryPage.title },
		[entryPage],
	);
	const trashedPages = useMemo(
		() =>
			new Set(
				nodes.filter((n) => n.entryOf && n.trashedAt !== null).map((n) => n.id),
			),
		[nodes],
	);
	const readTree = useCallback(
		() => void queryClient.invalidateQueries({ queryKey: ["notes"] }),
		[queryClient],
	);
	// The page went to the trash or away while it was open: the tree says which.
	useEffect(() => {
		if (live === "gone") readTree();
	}, [live, readTree]);
	const livePage =
		selected && selected.kind === "page" && selected.trashedAt === null
			? selected
			: undefined;
	// Its history belongs to the page that is open: another page closes it.
	const database = livePage?.database ? livePage : undefined;
	const historyNote =
		selected?.kind === "page" && history?.noteId === selected.id
			? selected
			: undefined;
	// Only when the open page changes: a history may be asked for just before its page is opened.
	const lastSelected = useRef(selectedId);
	useEffect(() => {
		if (lastSelected.current === selectedId) return;
		lastSelected.current = selectedId;
		setHistory((current) =>
			current && current.noteId !== selectedId ? null : current,
		);
	}, [selectedId]);
	const shownPage = livePage ?? historyNote;
	// "Rules for writing": Memory keeps it where it is, under its name
	const kept = !!livePage && !!memoryTree?.fixed.has(livePage.id);
	const versionShown =
		historyNote !== undefined && (narrow || history?.versionId != null);
	const selectVersion = useCallback(
		(versionId: string | null) =>
			setHistory((current) => current && { ...current, versionId }),
		[],
	);
	const closeHistory = useCallback(() => {
		historyHere = null;
		setHistory(null);
		// After whatever asked for it (a dialog, a list row) is gone.
		setTimeout(() => menuButton.current?.focus(), 0);
	}, []);
	// One step back: from a version to the list on a narrow screen, else out of the history.
	const historyBack = () => {
		if (narrow && history?.versionId) selectVersion(null);
		else closeHistory();
	};

	const doomed = dialog?.kind === "delete" ? dialog.node : null;
	const doomedVersions = useDoomedVersions(doomed);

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
		(
			message: string,
			kind: "error" | "info" | "success",
			action?: { label: string; onClick: () => void },
		) =>
			toast(message, {
				kind,
				// long enough to read and to take it back
				...(action ? { action, duration: 10_000 } : {}),
			}),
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
	// What a page column may point to.
	const linkable = useMemo(
		() =>
			nodes.filter(
				(n) => n.kind === "page" && n.trashedAt === null && !n.entryOf,
			),
		[nodes],
	);
	const trashCount = trashRoots(nodes).length;
	const tags = useMemo(() => allTags(nodes), [nodes]);

	// What the sidebar holds: search, New page / New folder, tag filter, the tree (or results, or the trash), Views.
	const panel = (
		<>
			<SearchBox onSearch={setQuery} value={query} />
			<div className="nt-actions">
				<div className="btn-split">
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
					<Menu
						items={[
							{
								label: "New database",
								icon: "table",
								disabled: readOnly,
								onSelect: () =>
									setDialog({ kind: "database", parentId: createParent }),
							},
						]}
						label="More kinds of page"
						trigger={
							<Button
								aria-label="More kinds of page"
								icon="chevron-down"
								iconOnly
								size="sm"
								variant="primary"
							/>
						}
					/>
				</div>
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
				{tree.isLoadingError ? (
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
						onHistory={(node) => {
							historyHere = node.id;
							setHistory({ noteId: node.id, versionId: null });
							open(node.id);
						}}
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
						memory={memoryTree}
						nodes={nodes}
						onProblem={problem}
						onToggle={toggle}
						selectedId={databaseOfEntry?.id ?? selectedId}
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

	// What a database block inside a page asks of the app.
	const blockHost = useMemo(
		() => ({
			open: (id: string) => open(id),
			readOnly,
			createSocket,
			now: clock,
		}),
		[open, readOnly, createSocket, clock],
	);

	return (
		<NotesBlockContext.Provider value={blockHost}>
			<NotesLiveScope online={live !== "offline"}>
				<div className="nt-box">
					{tree.data ? (
						<UnsentNotice
							nodes={nodes}
							readOnly={readOnly}
							treeAt={tree.dataUpdatedAt}
						/>
					) : null}
					<div
						className="nt"
						data-pane={pane}
						data-native={host === null ? undefined : wide ? "wide" : "compact"}
					>
						{sidebar}

						<div className="nt-main" ref={main}>
							{shownPage ? (
								<>
									<header className="nt-head">
										{host?.kind === "phone" ? null : (
											<Button
												aria-label={
													historyNote
														? narrow && history?.versionId
															? "Back to the list of versions"
															: "Back to the page"
														: "Back to the list"
												}
												className="nt-back"
												icon="arrow-left"
												iconOnly
												onClick={() => {
													// A trashed page has nothing behind its history but the list.
													if (historyNote && (livePage || history?.versionId))
														historyBack();
													else if (host) host.back();
													else setPane("tree");
												}}
												size="sm"
												variant="ghost"
											/>
										)}
										<div className="nt-titlerow">
											<div className="nt-heading">
												<h1 className="nt-name truncate">{shownPage.title}</h1>
												{!livePage ? (
													<div className="dim t11">In the trash</div>
												) : livePage.parentId ? (
													<div className="dim t11 truncate">
														{pathLabel(nodes, livePage.id)}
													</div>
												) : null}
											</div>
											{livePage ? (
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
											) : null}
										</div>
										{livePage ? (
											<>
												<PresenceChips peers={peers} />
												{host?.kind === "phone" ||
												versionShown ||
												database ? null : (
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
												{kept ? null : (
													<Button
														aria-label="Rename"
														icon="edit"
														iconOnly
														onClick={() =>
															setDialog({ kind: "rename", node: livePage })
														}
														size="sm"
														variant="ghost"
													/>
												)}
												<Menu
													align="end"
													items={[
														// The history of a database is another one (of its columns and entries).
														...(livePage.database
															? [
																	{
																		label: "Version history",
																		icon: "history" as const,
																		onSelect: () => {
																			openedHistory.current = true;
																			setDatabaseHistory({
																				id: livePage.id,
																				view: "versions",
																			});
																		},
																	},
																	{
																		label: "Deleted entries",
																		icon: "trash" as const,
																		onSelect: () => {
																			openedHistory.current = true;
																			setDatabaseHistory({
																				id: livePage.id,
																				view: "deleted",
																			});
																		},
																	},
																]
															: [
																	{
																		label: "Version history",
																		icon: "history" as const,
																		onSelect: () => {
																			openedHistory.current = true;
																			setHistory({
																				noteId: livePage.id,
																				versionId: null,
																			});
																		},
																	},
																]),
														...(readOnly || kept
															? []
															: [
																	{
																		label: "Move to trash",
																		icon: "trash" as const,
																		onSelect: () => void trash(livePage),
																	},
																]),
													]}
													label="Page actions"
													onCloseAutoFocus={(event) => {
														if (openedHistory.current) event.preventDefault();
														openedHistory.current = false;
													}}
													trigger={
														<Button
															aria-label="Page actions"
															icon="more-horizontal"
															iconOnly
															ref={menuButton}
															size="sm"
															variant="ghost"
														/>
													}
												/>
											</>
										) : null}
									</header>
									{/* biome-ignore lint/a11y/noStaticElementInteractions: Escape steps out of the history, from anywhere in it */}
									<div
										className="nt-body"
										data-narrow={narrow || undefined}
										onKeyDown={(event) => {
											// Not from a dialog of it (those are elsewhere in the document).
											if (
												event.key !== "Escape" ||
												!historyNote ||
												event.defaultPrevented ||
												!event.currentTarget.contains(event.target as Node)
											)
												return;
											event.preventDefault();
											historyBack();
										}}
									>
										{database ? (
											<DatabasePage
												history={
													databaseHistory?.id === database.id
														? databaseHistory.view
														: null
												}
												id={database.id}
												key={database.id}
												onHistory={(view) => {
													setDatabaseHistory(view && { id: database.id, view });
													if (!view)
														setTimeout(() => menuButton.current?.focus(), 0);
												}}
												pageTags={(pageId, disabled) => {
													const node = nodes.find((n) => n.id === pageId);
													return node ? (
														<TagEditor
															disabled={disabled}
															onChange={(next) =>
																mutations.setTags.mutateAsync({
																	id: pageId,
																	tags: next,
																})
															}
															suggestions={tags.map((t) => t.tag)}
															tags={node.tags}
														/>
													) : null;
												}}
												name={database.title}
												now={clock}
												onLive={setLive}
												createSocket={createSocket}
												linked={linked}
												linkedEntry={entry}
												onEntryLinkEnd={() => open(database.id, DONE)}
												onLinkedClose={() => open(database.id, DONE)}
												onLinkedMove={(pageId) => {
													const named = nodes.some(
														(n) => n.id === pageId && n.entryOf === database.id,
													);
													open(named ? pageId : database.id, DONE);
													return named;
												}}
												onTreeChanged={readTree}
												pages={linkable}
												readOnly={readOnly}
												trashedPages={trashedPages}
											/>
										) : null}
										{livePage && !database ? (
											// a page of Memory and its rules have parts of their own around the text
											<MemoryNoteScope noteId={livePage.id}>
												{/* Stays mounted behind a version: it goes on syncing, and it is what a version is compared with. */}
												<div className="nt-editor" hidden={versionShown}>
													<LazyNoteEditor
														autoFocus={
															livePage.id === justMade ||
															livePage.id === madeHere
														}
														createSocket={createSocket}
														fullWidth={livePage.fullWidth}
														key={livePage.id}
														label={label}
														noteId={livePage.id}
														title={livePage.title}
														notify={notify}
														onPage={setPageNow}
														onHistory={() =>
															setHistory({
																noteId: livePage.id,
																versionId: null,
															})
														}
														onPeers={setPeers}
														onLive={setLive}
														readOnly={readOnly}
													/>
													<LinkedFrom onOpen={open} pageId={livePage.id} />
												</div>
											</MemoryNoteScope>
										) : null}
										{historyNote ? (
											<History
												key={historyNote.id}
												narrow={narrow}
												noteId={historyNote.id}
												now={clock()}
												onClose={closeHistory}
												onSelect={selectVersion}
												page={livePage ? pageNow : null}
												readOnly={readOnly}
												trashed={!livePage}
												versionId={history?.versionId ?? null}
											/>
										) : null}
									</div>
								</>
							) : selected && selected.trashedAt !== null ? (
								<div className="nt-blank">
									<Empty
										actions={
											<>
												<Button
													onClick={() => void restore(selected)}
													variant="primary"
												>
													Restore
												</Button>
												{selected.kind === "page" && !selected.database ? (
													<Button
														icon="history"
														onClick={() =>
															setHistory({
																noteId: selected.id,
																versionId: null,
															})
														}
													>
														Version history
													</Button>
												) : null}
											</>
										}
										icon="trash"
										text="Restore it to read and edit it again."
										title="This note is in the trash"
									/>
								</div>
							) : selected && selected.kind === "folder" ? (
								<MemoryFolder id={selected.id}>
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
								</MemoryFolder>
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
								readOnly={readOnly}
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
						{dialog?.kind === "database" ? (
							<NewDatabaseDialog
								folder={
									nodes.find((n) => n.id === dialog.parentId)?.title ?? null
								}
								onClose={() => setDialog(null)}
								onSubmit={async ({ title, template }) => {
									const created = await mutations.createDatabase.mutateAsync({
										parentId: dialog.parentId,
										title,
										template,
									});
									if (dialog.parentId) toggle(dialog.parentId, true);
									open(created.id);
								}}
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
									dialog.node.kind === "folder"
										? "Rename folder"
										: "Rename page"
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
							confirmDisabled={doomedVersions.pending}
							confirmLabel={
								doomed?.database ? "Delete database" : "Delete page"
							}
							danger
							message={
								!doomed
									? ""
									: doomed.database
										? `"${doomed.title}" will be removed for good, with all its entries, their pages and files, and its history. This cannot be undone.`
										: deleteMessage(doomed.title, doomedVersions.kept)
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
			</NotesLiveScope>
		</NotesBlockContext.Provider>
	);
}
