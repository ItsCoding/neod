// The page of a database below its title: the views, the table and the editor of the cell that is open.
import { type NoteNode, orderBetween, TITLE_COLUMN } from "@neo/shared";
import {
	type KeyboardEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { type ToastHandle, useToast } from "@/components/ui/toast";
import { useIsDesktop } from "@/lib/hooks";
import type { CollabState } from "../editor/collab";
import { CellEditor } from "./CellEditor";
import { CellPopup } from "./CellPopup";
import { rawCell } from "./CellValue";
import { type CellRef, cellKey, DbTable } from "./DbTable";
import { newDbId } from "./ids";
import { dayOfInstant, titleColumn, viewColumns } from "./model";
import { PART } from "./store";
import { useDbStore } from "./useDbStore";
import "./db.css";

const NEW_TITLE = "New entry";
const PHONE_TITLE_WIDTH = 190;

export function DatabasePage({
	id,
	name = "Database",
	pages,
	readOnly,
	onLive,
	now = Date.now,
}: {
	/** The note id of the database. */
	id: string;
	name?: string;
	/** The pages a page column may point to. */
	pages: readonly NoteNode[];
	readOnly: boolean;
	/** For the status line. */
	onLive?: (state: CollabState) => void;
	now?: () => number;
}) {
	const [store, db] = useDbStore(id);
	const toast = useToast();
	const root = useRef<HTMLDivElement>(null);
	const [editing, setEditing] = useState<CellRef | null>(null);
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);
	const leave = useRef<(() => void) | null>(null);
	const saved = useRef<ToastHandle | null>(null);
	const locked = readOnly || !db.online;
	store.setReadOnly(readOnly);

	useEffect(() => {
		store.setHandlers({
			onMessage: (message) => toast(message, { kind: "error" }),
			onSaved: (commands) => {
				const first = commands[0];
				if (first?.op !== "entry.set" && first?.op !== "entry.add") return;
				const entry = store
					.getSnapshot()
					.entry(first.op === "entry.add" ? first.entry.id : first.entry);
				saved.current?.dismiss();
				saved.current = toast(
					first.op === "entry.add"
						? "Entry added"
						: `Saved: ${entry?.title ?? "the entry"}`,
					{
						kind: "success",
						action: { label: "Undo", onClick: () => store.undo() },
					},
				);
			},
		});
	}, [store, toast]);

	useEffect(() => {
		onLive?.(db.online ? "synced" : "offline");
	}, [db.online, onLive]);

	const today = dayOfInstant(now());
	const view = db.schema?.views.find((v) => v.id === db.viewId);
	const desktop = useIsDesktop();
	const columns = useMemo(
		() =>
			(db.schema ? viewColumns(db.schema, view) : []).map((c) =>
				// 390 px has to show more than the names.
				c.isTitle && !desktop
					? { ...c, width: Math.min(c.width, PHONE_TITLE_WIDTH) }
					: c,
			),
		[db.schema, view, desktop],
	);
	const context = useMemo(
		() =>
			db.schema && {
				schema: db.schema,
				today,
				pageTitle: (page: string) => pages.find((p) => p.id === page)?.title,
			},
		[db.schema, today, pages],
	);

	const cellElement = useCallback(
		(ref: CellRef) =>
			root.current?.querySelector<HTMLElement>(
				`[data-cell="${cellKey(ref)}"]`,
			) ?? null,
		[],
	);

	useLayoutEffect(() => {
		setAnchor(editing ? cellElement(editing) : null);
	}, [editing, cellElement]);

	const open = (ref: CellRef) => {
		store.pin(ref.entry);
		leave.current = null;
		setEditing(ref);
	};

	const close = (refocus: boolean) => {
		const ref = editing;
		leave.current = null;
		setEditing(null);
		store.pin(null);
		// After the popup has gone.
		if (ref && refocus) setTimeout(() => cellElement(ref)?.focus(), 0);
	};

	const set = (ref: CellRef, value: unknown) =>
		store.send([
			{
				op: "entry.set",
				entry: ref.entry,
				column: ref.column,
				value: value ?? null,
			},
		]);

	const addEntry = () => {
		const last = db.rows.reduce<string | null>(
			(max, e) => (max === null || e.sort > max ? e.sort : max),
			null,
		);
		const entryId = newDbId();
		const added = store.send([
			{
				op: "entry.add",
				entry: {
					id: entryId,
					title: NEW_TITLE,
					values: {},
					// With entries not read yet the last key is not known: one by the clock comes after all of them.
					sort: db.hasMore
						? `y${now().toString(36).padStart(9, "0")}1`
						: orderBetween(last, null),
					createdAt: now(),
					deletedAt: null,
					pageId: null,
				},
			},
		]);
		if (added) open({ entry: entryId, column: TITLE_COLUMN });
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
		// A text field has its own undo.
		const target = event.target as HTMLElement;
		if (target.matches("textarea, input:not([type=checkbox])")) return;
		const key = event.key.toLowerCase();
		const redo = key === "y" || (key === "z" && event.shiftKey);
		if (!redo && key !== "z") return;
		event.preventDefault();
		if (redo) store.redo();
		else store.undo();
	};

	if (db.status === "error")
		return (
			<div className="db-state">
				<Banner
					action={<RetryButton onClick={() => void store.reload()} />}
					kind="error"
					title="Could not load the database"
				>
					{db.error}
				</Banner>
			</div>
		);
	if (!db.schema || !context || db.status === "loading")
		return (
			<div className="db-state">
				<Skeleton kind="rows" lines={6} />
			</div>
		);

	const entry = editing ? db.entry(editing.entry) : undefined;
	const column =
		editing?.column === TITLE_COLUMN
			? titleColumn(db.schema)
			: db.schema.columns.find((c) => c.id === editing?.column);
	// The entry as it was last seen is good enough to keep typing into, should another device delete it now.
	const empty =
		db.rows.length === 0 && !db.query.search && (db.stats?.live ?? 0) === 0;
	const full = (db.stats?.live ?? 0) >= 10_000;

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: undo and redo from anywhere inside the database
		<div className="db" onKeyDown={onKeyDown} ref={root} tabIndex={-1}>
			<div className="db-bar">
				<div aria-label="Views" className="db-views" role="tablist">
					{db.schema.views.map((v) => (
						<button
							aria-selected={v.id === db.viewId}
							className={v.id === db.viewId ? "tab is-active" : "tab"}
							key={v.id}
							onClick={() => store.setQuery({ viewId: v.id })}
							role="tab"
							type="button"
						>
							{v.name}
						</button>
					))}
				</div>
				{locked ? null : (
					<Button
						disabled={full}
						icon="plus"
						onClick={addEntry}
						size="sm"
						variant="primary"
					>
						New entry
					</Button>
				)}
			</div>
			<div className="db-scroll scroll-thin">
				<DbTable
					addRow={
						locked || full || empty ? null : (
							<button className="db-addbtn" onClick={addEntry} type="button">
								+ New entry
							</button>
						)
					}
					columns={columns}
					context={context}
					count={db.total}
					name={name}
					onClear={(ref) => set(ref, undefined)}
					onEdit={open}
					onToggle={(ref) => {
						const at = db.entry(ref.entry)?.values[ref.column];
						set(ref, at === true ? undefined : true);
					}}
					readOnly={locked}
					rows={db.rows}
					total={db.total}
				/>
				{empty ? (
					<Empty
						actions={
							locked ? undefined : (
								<Button icon="plus" onClick={addEntry} variant="primary">
									New entry
								</Button>
							)
						}
						icon="table"
						text="An entry is one line here, with a page of its own behind it."
						title="No entries yet"
					/>
				) : null}
				{db.hasMore ? (
					<div className="db-more">
						<span>
							Showing {db.rows.length.toLocaleString("en-GB")} of{" "}
							{db.total.toLocaleString("en-GB")}
						</span>
						<Button
							loading={db.loadingMore}
							onClick={() => void store.loadMore()}
							size="sm"
						>
							{`Load ${PART} more`}
						</Button>
					</div>
				) : null}
			</div>
			{editing && anchor && entry && column ? (
				<CellPopup
					anchor={anchor}
					key={cellKey(editing)}
					label={`${column.name} of ${entry.title}`}
					onDismiss={(reason) => {
						if (reason === "outside") leave.current?.();
						close(reason === "escape");
					}}
				>
					<CellEditor
						close={() => close(true)}
						column={column}
						current={() => {
							const at = store.getSnapshot().entry(editing.entry);
							return at && rawCell(at, column);
						}}
						entry={entry}
						leave={leave}
						notify={(message) => toast(message, { kind: "error" })}
						pages={pages}
						save={(value) => set(editing, value)}
						today={today}
						upload={(file) => store.upload(file)}
					/>
				</CellPopup>
			) : null}
		</div>
	);
}
