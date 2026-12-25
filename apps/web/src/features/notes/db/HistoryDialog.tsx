// The history of a database: the kept states of its columns and views with what happened since each, and its deleted
// entries. Reading is for everybody; nothing that changes is offered without the right to change, or without a connection.
import {
	type DbSchema,
	type NotesDbRestored,
	type NotesDbVersionInfo,
	notesDbSchemaChanges,
} from "@neo/shared";
import {
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { TitleDialog } from "../dialogs";
import { useNotesApi } from "../queries";
import { versionWhen, versionWhenInText } from "../versions/model";
import { focusSoon } from "./focus-soon";
import { plainError } from "./plain-error";
import type { DbStore } from "./store";

export type HistoryView = "versions" | "deleted";

const ROWS = 30;
const LINES = 5;

export const dbHistoryKeys = {
	versions: (id: string) => ["notes", "db", id, "versions"] as const,
	version: (id: string, versionId: string) =>
		["notes", "db", id, "version", versionId] as const,
	deleted: (id: string) => ["notes", "db", id, "deleted"] as const,
	changes: (id: string, entryId: string) =>
		["notes", "db", id, "changes", entryId] as const,
};

/** Reads again when the database changed. */
export function useReadAgain(key: readonly unknown[], rev: number) {
	const client = useQueryClient();
	const seen = useRef(rev);
	const latest = useRef(key);
	latest.current = key;
	useEffect(() => {
		if (seen.current === rev) return;
		seen.current = rev;
		void client.invalidateQueries({ queryKey: latest.current });
	}, [rev, client]);
}

export function HistoryDialog({
	view,
	name,
	schema,
	rev,
	online,
	readOnly,
	saving,
	store,
	now,
	timeZone,
	restored,
	stillDeleted,
	onBringBack,
	onPurge,
	onView,
	onClose,
}: {
	view: HistoryView;
	/** The database's name. */
	name: string;
	/** The columns and views as they are now. */
	schema: DbSchema;
	rev: number;
	online: boolean;
	readOnly: boolean;
	/** Own changes are still on their way. */
	saving: boolean;
	store: DbStore;
	now: number;
	timeZone: string;
	/** Columns and views were restored: what a toast of before offered to undo is past. */
	restored(): void;
	/** False for an entry that this device just brought back. */
	stillDeleted(entryId: string): boolean;
	onBringBack(entryId: string): void;
	onPurge(entryId: string): void;
	onView(view: HistoryView): void;
	onClose(): void;
}) {
	const locked = readOnly || !online;
	const [keeping, setKeeping] = useState<{ versionId?: string } | null>(null);
	const api = useNotesApi().db;
	const client = useQueryClient();
	const reread = () =>
		client.invalidateQueries({
			queryKey: dbHistoryKeys.versions(store.id),
		});
	const offline = online ? null : (
		<p className="dim t12" role="status">
			You are offline. Nothing can be changed until the connection is back.
		</p>
	);
	return (
		<>
			<Dialog
				drawer
				footer={
					view === "deleted" ? (
						<Button icon="history" onClick={() => onView("versions")}>
							Columns and views
						</Button>
					) : (
						<>
							<Button icon="trash" onClick={() => onView("deleted")}>
								Deleted entries
							</Button>
							{locked ? null : (
								<Button icon="star" onClick={() => setKeeping({})}>
									Keep this version now
								</Button>
							)}
						</>
					)
				}
				onOpenChange={(open) => !open && onClose()}
				open
				phone="full"
				subtitle={
					view === "deleted"
						? "Newest first. Nothing here is removed by itself."
						: "What is in the entries is not changed by restoring these."
				}
				title={
					view === "deleted"
						? `Deleted entries of “${name}”`
						: `Columns and views of “${name}”`
				}
			>
				<div className="db-history">
					{offline}
					{view === "deleted" ? (
						<DeletedList
							id={store.id}
							locked={locked}
							now={now}
							timeZone={timeZone}
							onBringBack={onBringBack}
							onPurge={onPurge}
							online={online}
							rev={rev}
							stillDeleted={stillDeleted}
						/>
					) : (
						<VersionRows
							id={store.id}
							locked={locked}
							now={now}
							timeZone={timeZone}
							onClose={onClose}
							onName={(versionId) => setKeeping({ versionId })}
							online={online}
							reread={reread}
							restored={restored}
							rev={rev}
							saving={saving}
							schema={schema}
							store={store}
						/>
					)}
				</div>
			</Dialog>
			{keeping ? (
				<TitleDialog
					label="Name"
					maxLength={120}
					onClose={() => setKeeping(null)}
					onSubmit={async (given) => {
						await api.history.keepVersion({
							id: store.id,
							versionId: keeping.versionId,
							name: given,
						});
						await reread();
					}}
					submitLabel="Keep"
					title="Keep this version"
				/>
			) : null}
		</>
	);
}

function VersionRows({
	id,
	schema,
	rev,
	online,
	locked,
	saving,
	store,
	now,
	timeZone,
	restored,
	reread,
	onName,
	onClose,
}: {
	id: string;
	schema: DbSchema;
	rev: number;
	online: boolean;
	locked: boolean;
	saving: boolean;
	store: DbStore;
	now: number;
	timeZone: string;
	restored(): void;
	reread(): Promise<void>;
	onName(versionId: string): void;
	onClose(): void;
}) {
	const api = useNotesApi().db;
	const toast = useToast();
	const [shown, setShown] = useState(ROWS);
	const [asking, setAsking] = useState<{
		version: NotesDbVersionInfo;
		/** The same for every try, so that a repeated one does nothing twice. */
		commandId: string;
	} | null>(null);
	const list = useQuery({
		queryKey: dbHistoryKeys.versions(id),
		queryFn: () => api.history.versions({ id }),
		refetchOnMount: "always",
	});
	useReadAgain(dbHistoryKeys.versions(id), rev);

	const undo = (answer: NotesDbRestored) => ({
		label: "Undo",
		onClick: () =>
			void store
				.restoreVersion(answer.keptId, crypto.randomUUID(), answer.schemaHash)
				.then(() => toast("Restore undone", { kind: "success" }))
				.catch((error) =>
					toast.error(
						"Could not undo the restore",
						new Error(plainError(error)),
					),
				)
				.finally(() => void reread()),
	});

	const restore = async () => {
		if (!asking) return;
		const { version, commandId } = asking;
		let answer: NotesDbRestored;
		try {
			answer = await store.restoreVersion(version.id, commandId);
		} finally {
			// Also after a failure: the version may be gone.
			void reread();
		}
		restored();
		onClose();
		// The message and its Undo outlive this dialog: they use nothing of it.
		toast(
			`Restored the columns and views of ${versionWhenInText(version.at, now, timeZone)}`,
			{ kind: "success", duration: 15_000, action: undo(answer) },
		);
	};

	const unname = async (version: NotesDbVersionInfo) => {
		try {
			await api.history.keepVersion({ id, versionId: version.id, name: null });
		} catch (error) {
			toast.error("Could not change the version", new Error(plainError(error)));
		}
		void reread();
	};

	if (!list.data) {
		if (list.isError)
			return (
				<Banner
					action={<RetryButton onClick={() => void list.refetch()} />}
					kind="error"
					title="Could not load the history"
				>
					{plainError(list.error)}
				</Banner>
			);
		return online ? <Skeleton kind="rows" lines={4} /> : null;
	}
	if (list.data.length === 0)
		return (
			<p className="dim db-log-none">
				No earlier state is kept yet. neod keeps one while columns and views are
				changed, and always before a column is deleted or changes its type.
			</p>
		);
	return (
		<>
			<ul aria-label="Kept columns and views" className="db-log">
				{list.data.slice(0, shown).map((version) => (
					<VersionRow
						disabled={saving}
						id={id}
						key={version.id}
						locked={locked}
						now={now}
						timeZone={timeZone}
						onName={() => onName(version.id)}
						onRestore={() =>
							setAsking({ version, commandId: crypto.randomUUID() })
						}
						onUnname={() => void unname(version)}
						online={online}
						schema={schema}
						version={version}
					/>
				))}
			</ul>
			{list.data.length > shown ? (
				<Button onClick={() => setShown(shown + ROWS)} size="sm">
					Show older states
				</Button>
			) : null}
			<ConfirmDialog
				confirmDisabled={locked || saving}
				confirmLabel="Restore"
				message={
					<>
						The columns and views go back to how they were{" "}
						<strong>
							{asking
								? versionWhenInText(asking.version.at, now, timeZone)
								: ""}
						</strong>
						. A column that comes back brings the values that are still kept for
						it. A column added or changed in type since then leaves; what is in
						it is not shown any more. The entries themselves stay: none is added
						or removed. Everyone who has this database open sees the change at
						once. How it is now is kept first, so you can undo it.
					</>
				}
				onConfirm={restore}
				onOpenChange={(open) => !open && setAsking(null)}
				open={asking !== null}
				title="Restore these columns and views?"
			/>
		</>
	);
}

function VersionRow({
	id,
	version,
	schema,
	online,
	locked,
	disabled,
	now,
	timeZone,
	onRestore,
	onName,
	onUnname,
}: {
	id: string;
	version: NotesDbVersionInfo;
	schema: DbSchema;
	online: boolean;
	locked: boolean;
	disabled: boolean;
	now: number;
	timeZone: string;
	onRestore(): void;
	onName(): void;
	onUnname(): void;
}) {
	const api = useNotesApi().db;
	const [all, setAll] = useState(false);
	const content = useQuery({
		queryKey: dbHistoryKeys.version(id, version.id),
		queryFn: () => api.history.versionContent({ id, versionId: version.id }),
		// What a version holds never changes.
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const changes = content.data
		? notesDbSchemaChanges(content.data.schema, schema)
		: null;
	const when = versionWhen(version.at, now, timeZone);
	return (
		<li>
			<time>{when}</time>
			<div className="db-log-what">
				{version.name !== null ? (
					<strong className="db-log-name">
						<Icon name="star" size="sm" />
						<span>{version.name}</span>
					</strong>
				) : null}
				{changes === null ? (
					<span className="dim">
						{content.isError
							? "Could not read this state."
							: online
								? "Looking…"
								: "Not loaded."}
					</span>
				) : changes.length === 0 ? (
					<span className="dim">Same columns and views as now</span>
				) : (
					(all ? changes : changes.slice(0, LINES)).map((line) => (
						<span key={line}>{line}</span>
					))
				)}
				{changes && changes.length > LINES && !all ? (
					<button
						className="db-log-more"
						onClick={() => setAll(true)}
						type="button"
					>
						And {changes.length - LINES} more
					</button>
				) : null}
				{version.device ? <small>{version.device}</small> : null}
			</div>
			{locked ? null : (
				<div className="db-log-acts">
					{version.name === null ? (
						<Button
							aria-label={`Name the state of ${when}`}
							icon="star"
							iconOnly
							onClick={onName}
							size="sm"
							title="Keep by name"
							variant="ghost"
						/>
					) : (
						<Button
							aria-label={`Stop keeping ${version.name}`}
							onClick={onUnname}
							size="sm"
							variant="ghost"
						>
							Stop keeping
						</Button>
					)}
					{changes && changes.length === 0 ? null : (
						<Button
							aria-label={`Restore the columns and views of ${when}`}
							disabled={!content.data || disabled}
							onClick={onRestore}
							size="sm"
						>
							Restore
						</Button>
					)}
				</div>
			)}
		</li>
	);
}

/** Runs after a row has left the list or come into it. */
function OnRowsChanged({ count, run }: { count: number; run(): void }) {
	// biome-ignore lint/correctness/useExhaustiveDependencies: once for each change of the number of rows
	useEffect(run, [count]);
	return null;
}

function DeletedList({
	id,
	rev,
	online,
	locked,
	now,
	timeZone,
	stillDeleted,
	onBringBack,
	onPurge,
}: {
	id: string;
	rev: number;
	online: boolean;
	locked: boolean;
	now: number;
	timeZone: string;
	stillDeleted(entryId: string): boolean;
	onBringBack(entryId: string): void;
	/** Deletes the entry for good. */
	onPurge(entryId: string): void;
}) {
	const [asked, setAsked] = useState<{ id: string; title: string } | null>(
		null,
	);
	/** What asked the question: it gets the keyboard back. */
	const opener = useRef<HTMLElement | null>(null);
	/** A row was brought back or deleted here: when it leaves, its button goes with the focus. */
	const acted = useRef(false);
	const rows = useRef<HTMLDivElement>(null);
	const api = useNotesApi().db;
	const list = useInfiniteQuery({
		queryKey: dbHistoryKeys.deleted(id),
		queryFn: ({ pageParam }) =>
			api.history.deleted({ id, cursor: pageParam ?? undefined }),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.next,
		refetchOnMount: "always",
	});
	useReadAgain(dbHistoryKeys.deleted(id), rev);

	if (!list.data) {
		if (list.isError)
			return (
				<Banner
					action={<RetryButton onClick={() => void list.refetch()} />}
					kind="error"
					title="Could not load the deleted entries"
				>
					{plainError(list.error)}
				</Banner>
			);
		return online ? <Skeleton kind="rows" lines={4} /> : null;
	}
	const entries = list.data.pages
		.flatMap((page) => page.entries)
		.filter((e) => stillDeleted(e.id));
	return (
		<div className="db-deleted" ref={rows} tabIndex={-1}>
			<OnRowsChanged
				count={entries.length}
				run={() => {
					const at = document.activeElement;
					if (!acted.current || (at && at !== document.body)) return;
					(
						rows.current?.querySelector<HTMLElement>(
							'[aria-label^="Bring back"]',
						) ?? rows.current
					)?.focus();
				}}
			/>
			{entries.length === 0 && !list.hasNextPage ? (
				<p className="dim db-log-none">No entry was deleted.</p>
			) : (
				<ul aria-label="Deleted entries" className="db-log">
					{entries.map((entry) => (
						<li key={entry.id}>
							<time>
								{entry.deletedAt === null
									? ""
									: versionWhen(entry.deletedAt, now, timeZone)}
							</time>
							<div className="db-log-what">
								<span className="db-log-title">{entry.title}</span>
							</div>
							{locked ? null : (
								<div className="db-log-acts">
									<Button
										aria-label={`Delete ${entry.title} for good`}
										disabled={!online}
										icon="trash"
										iconOnly
										onClick={(event) => {
											opener.current = event.currentTarget;
											setAsked(entry);
										}}
										size="sm"
										title="Delete for good"
										variant="ghost"
									/>
									<Button
										aria-label={`Bring back ${entry.title}`}
										onClick={() => {
											acted.current = true;
											onBringBack(entry.id);
										}}
										size="sm"
									>
										Bring it back
									</Button>
								</div>
							)}
						</li>
					))}
				</ul>
			)}
			{list.hasNextPage ? (
				<Button
					disabled={!online}
					loading={list.isFetchingNextPage}
					onClick={() => void list.fetchNextPage()}
					size="sm"
				>
					Load 100 more
				</Button>
			) : null}
			<ConfirmDialog
				confirmLabel="Delete for good"
				danger
				message={`“${asked?.title ?? ""}” and its page are removed. This cannot be undone.`}
				onConfirm={async () => {
					acted.current = true;
					if (asked) onPurge(asked.id);
				}}
				onOpenChange={(open) => {
					if (open) return;
					setAsked(null);
					focusSoon(() =>
						opener.current?.isConnected ? opener.current : rows.current,
					);
				}}
				open={asked !== null}
				title="Delete for good?"
			/>
		</div>
	);
}
