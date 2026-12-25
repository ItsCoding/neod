// One entry at the side of its database (the whole screen on the phone): its title, every column with the editors of the
// table, and below them its page.
import { type DbColumn, type DbEntry, TITLE_COLUMN } from "@neo/shared";
import clsx from "clsx";
import {
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { useLayer } from "@/components/ui/layer";
import { Segmented } from "@/components/ui/segmented";
import { useIsDesktop } from "@/lib/hooks";
import { useSheetPresence } from "@/lib/sheet-presence";
import { StaleLine } from "../things/react";
import { statusThing } from "../things/source";
import { type CellContext, CellValue, rawCell } from "./CellValue";
import { isEditableType, titleColumn, typeInfo } from "./model";

const TABBABLE =
	'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[contenteditable="true"],[tabindex]:not([tabindex="-1"])';

/** Keeps Tab inside the panel. */
function wrapTab(event: KeyboardEvent<HTMLDivElement>) {
	if (event.key !== "Tab" || event.defaultPrevented) return;
	const all = [
		...event.currentTarget.querySelectorAll<HTMLElement>(TABBABLE),
	].filter((e) => !e.closest("[hidden]"));
	const edge = event.shiftKey ? all[0] : all.at(-1);
	if (document.activeElement !== edge) return;
	event.preventDefault();
	(event.shiftKey ? all.at(-1) : all[0])?.focus();
}

export type EntryPanelProps = {
	/** The database's name. */
	name: string;
	open: boolean;
	/** `loading` while it is looked for, `gone` when there is no such entry. */
	state: "ready" | "loading" | "gone";
	entry: DbEntry | undefined;
	/** Every column but the title. */
	columns: readonly DbColumn[];
	context: CellContext;
	locked: boolean;
	/** Why nothing can be done just now (the connection). */
	notice: string | null;
	/** The wide view, which takes the whole window. */
	full: boolean;
	panelRef: RefObject<HTMLDivElement | null>;
	/** The editor of a column that stands in the panel itself; null for one that opens from its value. */
	inline?(column: DbColumn, entry: DbEntry): ReactNode;
	/** An editor of a value is open on top of the panel. */
	editing: boolean;
	onFull(full: boolean): void;
	onField(column: string, anchor: HTMLElement): void;
	onToggle(column: string): void;
	/** Undefined at the first and the last entry. */
	onPrevious?: () => void;
	onNext?: () => void;
	onDelete(): void;
	onRestore(): void;
	onClose(): void;
	/** The pages: the shown entry's and those with text still on its way. */
	children: ReactNode;
	/** What was changed in the entry, shown in place of its fields and page. */
	changes(entry: DbEntry): ReactNode;
	/** The page's version history is shown: it takes the place of the entry. */
	past: boolean;
};

export function EntryPanel({
	name,
	open,
	state,
	entry,
	columns,
	context,
	locked,
	notice,
	full,
	panelRef,
	editing,
	onFull,
	onField,
	inline,
	onToggle,
	onPrevious,
	onNext,
	onDelete,
	onRestore,
	onClose,
	children,
	changes,
	past,
}: EntryPanelProps) {
	const layer = useLayer();
	const desktop = useIsDesktop();
	const heading = useId();
	const ids = useId();
	useSheetPresence(open && !desktop);
	const [tab, setTab] = useState("entry");
	// The panel opens with the entry; going to the next one keeps what is looked at.
	useEffect(() => {
		if (!open) setTab("entry");
	}, [open]);
	const listed = tab === "changes" && state === "ready" && entry !== undefined;
	const deleted = entry !== undefined && entry.deletedAt !== null;
	const close = useRef(onClose);
	close.current = onClose;
	const busy = useRef(editing);
	busy.current = editing;

	// In a window of the desktop view the panel is modal to that window.
	const windowed = !layer.modal;
	const { onDialogOpenChange } = layer;
	useEffect(() => {
		if (!open || !windowed) return;
		onDialogOpenChange(true);
		return () => onDialogOpenChange(false);
	}, [open, windowed, onDialogOpenChange]);

	/** Whether the last editor that had the keyboard is the panel's. */
	const inside = useRef(false);
	useEffect(() => {
		if (!open) return;
		const onFocus = (event: FocusEvent) => {
			const target = event.target as Element;
			if (panelRef.current?.contains(target)) inside.current = true;
			else if (target.closest("[data-slate-editor]")) inside.current = false;
		};
		onFocus({ target: document.activeElement ?? document.body } as never);
		document.addEventListener("focusin", onFocus);
		return () => document.removeEventListener("focusin", onFocus);
	}, [open, panelRef]);

	// Escape closes the innermost thing: whatever is open inside has taken the key before it arrives here.
	useEffect(() => {
		if (!open) return;
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || busy.current)
				return;
			const target = event.target as Element;
			// A block that is selected has the keyboard in a hidden field of its editor, outside the panel.
			const selected =
				inside.current && target.classList.contains("slate-shadow-input");
			if (
				!selected &&
				target !== document.body &&
				!panelRef.current?.contains(target)
			)
				return;
			if (!layer.isActive()) return;
			event.preventDefault();
			close.current();
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [open, layer, panelRef]);

	// The title takes the focus when the panel opens, and whenever what had it has gone.
	const ready = state === "ready";
	// biome-ignore lint/correctness/useExhaustiveDependencies: looked at again with another entry
	useEffect(() => {
		if (!open) return;
		const panel = panelRef.current;
		if (!panel || panel.contains(document.activeElement)) return;
		(panel.querySelector<HTMLElement>("[data-autofocus]") ?? panel).focus();
	}, [open, ready, entry?.id, deleted, panelRef]);

	const value = (column: DbColumn, of: DbEntry) => {
		const label = `${ids}-${column.id}-l`;
		const shown = `${ids}-${column.id}-v`;
		const editable = !locked && !deleted && isEditableType(column.type);
		// The card of a thing and of its status is there also for whoever only looks.
		const card =
			column.type === "status"
				? statusThing(context.schema, of, column) !== null
				: column.type === "thing" && rawCell(of, column) !== undefined;
		const content = (
			column.type === "status"
				? !card
				: rawCell(of, column) === undefined
		) ? (
			<span className="db-field-empty">Empty</span>
		) : (
			<CellValue column={column} context={context} entry={of} />
		);
		const own = !deleted && (editable || notice) ? inline?.(column, of) : null;
		if (own) return <div className="db-field-v is-inline">{own}</div>;
		if (column.type === "checkbox")
			return (
				<div className="db-field-v">
					<input
						aria-labelledby={label}
						checked={of.values[column.id] === true}
						className="db-check"
						data-field={column.id}
						disabled={!editable}
						onChange={() => onToggle(column.id)}
						type="checkbox"
					/>
				</div>
			);
		if (!editable && !card)
			return (
				<div className="db-field-v" id={shown}>
					{content}
				</div>
			);
		// A link and a file are links of their own: the button that edits them stands beside them.
		const links =
			(column.type === "link" || column.type === "file") &&
			rawCell(of, column) !== undefined;
		if (links)
			return (
				<div className="db-field-v">
					{content}
					<Button
						aria-label={`Edit ${column.name}`}
						data-field={column.id}
						icon="edit"
						iconOnly
						onClick={(event) => onField(column.id, event.currentTarget)}
						size="sm"
						variant="ghost"
					/>
				</div>
			);
		return (
			<button
				aria-haspopup="dialog"
				aria-labelledby={`${label} ${shown}`}
				className="db-field-v"
				data-field={column.id}
				onClick={(event) => onField(column.id, event.currentTarget)}
				type="button"
			>
				<span className="db-field-in" id={shown}>
					{content}
				</span>
			</button>
		);
	};

	const body = () => {
		if (past) return null;
		if (state === "loading") return <Skeleton kind="rows" lines={6} />;
		if (state === "gone" || !entry)
			return <p>This entry was deleted or no longer exists.</p>;
		const title = titleColumn(context.schema);
		const tabs = (
			<div className="db-entry-tabs">
				<Segmented
					label="Show"
					onValueChange={setTab}
					options={[
						{ value: "entry", label: "Entry" },
						{ value: "changes", label: "Changes" },
					]}
					value={tab}
				/>
			</div>
		);
		if (listed)
			return (
				<>
					{tabs}
					{changes(entry)}
				</>
			);
		return (
			<>
				{tabs}
				{notice ? (
					<p className="err" role="alert">
						{notice}
					</p>
				) : null}
				<StaleLine />
				{deleted ? (
					<Banner
						action={
							locked ? undefined : (
								<Button data-autofocus onClick={onRestore} size="sm">
									Bring it back
								</Button>
							)
						}
						kind="info"
					>
						This entry was deleted meanwhile.
					</Banner>
				) : null}
				<h3 className="db-etitle">
					{locked || deleted ? (
						entry.title
					) : (
						<button
							aria-haspopup="dialog"
							aria-label={`${title.name}: ${entry.title}`}
							data-autofocus
							data-field={TITLE_COLUMN}
							onClick={(event) => onField(TITLE_COLUMN, event.currentTarget)}
							type="button"
						>
							{entry.title}
						</button>
					)}
				</h3>
				<div className="db-fields">
					{columns.map((column) => (
						<div className="db-field" key={column.id}>
							<span className="db-field-l" id={`${ids}-${column.id}-l`}>
								<Icon name={typeInfo(column.type).icon} size="xs" />
								{column.name}
							</span>
							{value(column, entry)}
						</div>
					))}
				</div>
			</>
		);
	};

	return createPortal(
		<div
			className="dlg-scrim is-drawer db-entry-scrim"
			hidden={!open}
			onPointerDown={(event) => {
				if (event.target === event.currentTarget && !editing) onClose();
			}}
		>
			<div
				aria-labelledby={heading}
				aria-modal="true"
				className={clsx("dlg is-drawer db-entry", full && "is-wide")}
				data-phone="full"
				onKeyDown={wrapTab}
				ref={panelRef}
				role="dialog"
				tabIndex={-1}
			>
				<div className="dlg-h db-entry-h">
					<h2 className="truncate" id={heading}>
						Entry in {name}
					</h2>
					<div className="db-entry-acts">
						<Button
							aria-label="Previous entry"
							disabled={!onPrevious}
							icon="arrow-up"
							iconOnly
							onClick={onPrevious}
							size="sm"
							variant="ghost"
						/>
						<Button
							aria-label="Next entry"
							disabled={!onNext}
							icon="arrow-down"
							iconOnly
							onClick={onNext}
							size="sm"
							variant="ghost"
						/>
						{desktop ? (
							<Button
								aria-label="Open as full page"
								aria-pressed={full}
								icon={full ? "minimize" : "maximize"}
								iconOnly
								onClick={() => onFull(!full)}
								size="sm"
								variant="ghost"
							/>
						) : null}
						{locked ? null : (
							<Button
								aria-label="Delete entry"
								disabled={!ready || deleted}
								icon="trash"
								iconOnly
								onClick={onDelete}
								size="sm"
								variant="ghost"
							/>
						)}
						<Button
							aria-label="Close"
							icon="x"
							iconOnly
							onClick={onClose}
							size="sm"
							variant="ghost"
						/>
					</div>
				</div>
				<div className="dlg-b scroll-thin">
					{open ? body() : null}
					{/* Stays while the changes are shown: typed text is on its way from here. */}
					<div hidden={listed}>{children}</div>
				</div>
			</div>
		</div>,
		layer.container ?? document.body,
	);
}
