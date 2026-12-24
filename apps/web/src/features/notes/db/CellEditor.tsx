// The editor of one cell, by the type of its column. Typed text stays the editor's own until it is saved, so that a change
// from another device never takes it away; an editor that was only looked at saves nothing.
import {
	asDate,
	type DbColumn,
	type DbDateValue,
	type DbEntry,
	type NoteNode,
	NoteTitle,
	noteFileUrl,
	TITLE_COLUMN,
} from "@neo/shared";
import clsx from "clsx";
import { type KeyboardEvent, type MutableRefObject, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { errorText } from "@/lib/errors";
import { useKeepMounted } from "@/lib/window";
import { Choice, filesOf, rawCell } from "./CellValue";
import { MiniMonth } from "./MiniMonth";
import { dayOfInstant, parseNumberInput, timeOfInstant } from "./model";

export type EditorProps = {
	entry: DbEntry;
	column: DbColumn;
	pages: readonly NoteNode[];
	today: string;
	/** Saves a value (undefined: empty). False when it could not be done, which was said. */
	save(value: unknown): boolean;
	close(): void;
	/** Set by an editor with typed text: saves it when the editor is left. */
	leave: MutableRefObject<(() => void) | null>;
	upload(file: File): Promise<{ fileId: string; name: string }>;
	notify(message: string): void;
	/** The value now, for a save that ends later. */
	current(): unknown;
};

const labelOf = (column: DbColumn, entry: DbEntry) =>
	`${column.name} of ${entry.title}`;

function TextEditor({ entry, column, save, close, leave }: EditorProps) {
	const value = rawCell(entry, column);
	const [initial] = useState(() => (value === undefined ? "" : String(value)));
	const [draft, setDraft] = useState(initial);
	const [problem, setProblem] = useState<string | null>(null);
	const multiline = column.type === "text" && column.id !== TITLE_COLUMN;

	const commit = (): boolean => {
		if (draft === initial) return true;
		if (column.id === TITLE_COLUMN) {
			const title = NoteTitle.safeParse(draft);
			if (!title.success) {
				setProblem(title.error.issues[0]?.message ?? "Give it a title");
				return false;
			}
			return save(title.data);
		}
		if (column.type === "number") {
			const number = parseNumberInput(draft);
			if (!number.ok) {
				setProblem("Type a number, such as 12 or 12,5.");
				return false;
			}
			return save(number.value);
		}
		return save(draft.trim() === "" ? undefined : draft);
	};
	leave.current = () => {
		commit();
	};
	const submit = () => {
		if (commit()) close();
	};
	const props = {
		"aria-label": labelOf(column, entry),
		className: "control db-input",
		"data-autofocus": true,
		value: draft,
		onChange: (event: { target: { value: string } }) => {
			setDraft(event.target.value);
			setProblem(null);
		},
		onKeyDown: (event: KeyboardEvent) => {
			if (event.key !== "Enter" || event.shiftKey) return;
			if (event.nativeEvent.isComposing) return;
			event.preventDefault();
			submit();
		},
	};

	return (
		<div className="db-edit">
			<div className="db-edit-row">
				{multiline ? (
					<textarea {...props} rows={3} />
				) : (
					<input
						{...props}
						inputMode={column.type === "number" ? "decimal" : undefined}
					/>
				)}
				<Button onClick={submit} size="sm" variant="primary">
					Save
				</Button>
			</div>
			{problem ? (
				<p className="err" role="alert">
					{problem}
				</p>
			) : (
				<p className="dim t11">
					{multiline
						? "Enter saves, Shift+Enter starts a new line."
						: "Enter saves."}
				</p>
			)}
		</div>
	);
}

/** Arrow keys move between the options; Tab leaves as usual. */
function arrows(event: KeyboardEvent<HTMLDivElement>) {
	const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
	if (!step) return;
	event.preventDefault();
	const all = [
		...event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'),
	];
	const at = all.indexOf(document.activeElement as HTMLElement);
	all[(at + step + all.length) % all.length]?.focus();
}

function ChoiceEditor({ entry, column, save, close }: EditorProps) {
	const several = column.type === "choices";
	const value = rawCell(entry, column);
	const chosen: unknown[] = Array.isArray(value) ? value : [value];
	const options = column.options ?? [];
	const first = options.find((o) => chosen.includes(o.id)) ?? options[0];

	const pick = (id: string) => {
		const has = chosen.includes(id);
		if (!several) {
			if (save(has ? undefined : id)) close();
			return;
		}
		const rest = chosen.filter((c): c is string => typeof c === "string");
		save(has ? rest.filter((c) => c !== id) : [...rest, id]);
	};

	return (
		<>
			<div className="menu-h" aria-hidden="true">
				{several ? "Pick any" : "Pick one"}
			</div>
			{options.length === 0 ? (
				<p className="dim db-note">No choices yet.</p>
			) : (
				<div
					aria-label={labelOf(column, entry)}
					aria-multiselectable={several || undefined}
					onKeyDown={arrows}
					role="listbox"
				>
					{options.map((option) => (
						<button
							aria-selected={chosen.includes(option.id)}
							className="menu-item"
							data-autofocus={option === first || undefined}
							key={option.id}
							onClick={() => pick(option.id)}
							role="option"
							type="button"
						>
							<Choice column={column} id={option.id} />
							{chosen.includes(option.id) ? (
								<span className="menu-check">
									<Icon name="check" size="sm" />
								</span>
							) : null}
						</button>
					))}
				</div>
			)}
		</>
	);
}

/** The instant of a plain day at a time of day, in this device's time zone. */
const instant = (day: string, time: string): number =>
	new Date(`${day}T${time}:00`).getTime();

function DateEditor({ entry, column, today, save, close }: EditorProps) {
	const date = asDate(rawCell(entry, column));
	const [target, setTarget] = useState<"start" | "end">("start");
	const dayOf = (v: string | number | undefined) =>
		v === undefined ? undefined : typeof v === "string" ? v : dayOfInstant(v);
	const start = dayOf(date?.start);
	const end = dayOf(date?.end);
	const timeOf = (which: "start" | "end") => {
		const v = date?.[which];
		return typeof v === "number" ? timeOfInstant(v) : "09:00";
	};

	/** Puts days and times together; an end before the start moves the other side along. */
	const build = (
		days: { start: string; end?: string },
		times: { start: string; end: string } | null,
	): DbDateValue => {
		// A key with nothing in it is not plain data: no `end` at all without one.
		if (!times)
			return {
				time: false,
				start: days.start,
				...(days.end === undefined ? {} : { end: days.end }),
			};
		const from = instant(days.start, times.start);
		if (days.end === undefined) return { time: true, start: from };
		return {
			time: true,
			start: from,
			end: Math.max(from, instant(days.end, times.end)),
		};
	};
	const times = date?.time
		? { start: timeOf("start"), end: timeOf("end") }
		: null;

	const pick = (day: string) => {
		let from = start ?? day;
		let to = end;
		if (target === "end" && to !== undefined) {
			to = day;
			if (day < from) from = day;
		} else {
			from = day;
			if (to !== undefined && to < day) to = day;
		}
		const more = times !== null || to !== undefined;
		if (save(build({ start: from, end: to }, times)) && !more) close();
	};

	const setTime = (which: "start" | "end", value: string) => {
		if (!start || !times || !/^\d\d:\d\d$/.test(value)) return;
		save(build({ start, end }, { ...times, [which]: value }));
	};

	return (
		<>
			{end !== undefined ? (
				<div className="seg db-seg">
					<button
						aria-pressed={target === "start"}
						onClick={() => setTarget("start")}
						type="button"
					>
						Start
					</button>
					<button
						aria-pressed={target === "end"}
						onClick={() => setTarget("end")}
						type="button"
					>
						End
					</button>
				</div>
			) : null}
			<MiniMonth
				onPick={pick}
				today={today}
				value={target === "end" && end !== undefined ? end : start}
			/>
			<div className="menu-sep" />
			{date?.time ? (
				<div className="db-times">
					<input
						aria-label="Start time"
						className="control"
						defaultValue={timeOf("start")}
						key={`s${timeOf("start")}`}
						onBlur={(e) => setTime("start", e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") setTime("start", e.currentTarget.value);
						}}
						type="time"
					/>
					{end !== undefined ? (
						<input
							aria-label="End time"
							className="control"
							defaultValue={timeOf("end")}
							key={`e${timeOf("end")}`}
							onBlur={(e) => setTime("end", e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter") setTime("end", e.currentTarget.value);
							}}
							type="time"
						/>
					) : null}
				</div>
			) : null}
			<label className="switch-row db-switch">
				<span>With a time</span>
				<span className="switch">
					<input
						checked={date?.time === true}
						onChange={(event) => {
							const from = start ?? today;
							save(
								build(
									{ start: from, end },
									event.target.checked
										? { start: "09:00", end: "10:00" }
										: null,
								),
							);
						}}
						type="checkbox"
					/>
					<span className="switch-ui" />
				</span>
			</label>
			<label className="switch-row db-switch">
				<span>End date</span>
				<span className="switch">
					<input
						checked={end !== undefined}
						onChange={(event) => {
							const from = start ?? today;
							const on = event.target.checked;
							if (!on) setTarget("start");
							else setTarget("end");
							save(build({ start: from, end: on ? from : undefined }, times));
						}}
						type="checkbox"
					/>
					<span className="switch-ui" />
				</span>
			</label>
			{date ? (
				<button
					className="menu-item"
					onClick={() => {
						if (save(undefined)) close();
					}}
					type="button"
				>
					<Icon name="x" />
					<span>Clear the date</span>
				</button>
			) : null}
		</>
	);
}

function FileEditor({
	entry,
	column,
	save,
	upload,
	notify,
	current,
}: EditorProps) {
	const files = filesOf(rawCell(entry, column));
	const [busy, setBusy] = useState(false);
	useKeepMounted(busy);

	const add = async (chosen: File[]) => {
		setBusy(true);
		for (const file of chosen) {
			try {
				const added = await upload(file);
				// What the cell holds now, not what it held when the upload began.
				save([...filesOf(current()), added]);
			} catch (error) {
				notify(errorText(error));
			}
		}
		setBusy(false);
	};

	return (
		<>
			{files.map((file) => (
				<div className="db-filerow" key={file.fileId}>
					<a
						className="menu-item"
						href={noteFileUrl(file.fileId)}
						rel="noopener noreferrer"
						target="_blank"
					>
						<Icon name="paperclip" />
						<span className="truncate">{file.name}</span>
					</a>
					<Button
						aria-label={`Remove ${file.name}`}
						icon="x"
						iconOnly
						onClick={() => save(files.filter((f) => f.fileId !== file.fileId))}
						size="sm"
						variant="ghost"
					/>
				</div>
			))}
			<label className={clsx("menu-item db-upload", busy && "is-disabled")}>
				<Icon name={busy ? "loader" : "upload"} spin={busy} />
				<span>Upload a file…</span>
				<input
					className="sr-only"
					data-autofocus
					disabled={busy}
					multiple
					onChange={(event) => {
						const chosen = [...(event.target.files ?? [])];
						event.target.value = "";
						void add(chosen);
					}}
					type="file"
				/>
			</label>
		</>
	);
}

function PageEditor({ entry, column, pages, save, close }: EditorProps) {
	const [search, setSearch] = useState("");
	const value = rawCell(entry, column);
	const found = pages
		.filter((p) => p.title.toLowerCase().includes(search.trim().toLowerCase()))
		.slice(0, 50);
	const pick = (id: string | undefined) => {
		if (save(id)) close();
	};
	return (
		<>
			<div className="db-edit">
				<input
					aria-label="Search pages"
					className="control db-input"
					data-autofocus
					onChange={(event) => setSearch(event.target.value)}
					value={search}
				/>
			</div>
			<div
				aria-label={labelOf(column, entry)}
				onKeyDown={arrows}
				role="listbox"
			>
				{found.map((page) => (
					<button
						aria-selected={value === page.id}
						className="menu-item"
						key={page.id}
						onClick={() => pick(page.id)}
						role="option"
						type="button"
					>
						<Icon name="file-text" />
						<span className="truncate">{page.title}</span>
					</button>
				))}
				<button
					aria-selected={value === undefined}
					className="menu-item"
					onClick={() => pick(undefined)}
					role="option"
					type="button"
				>
					<Icon name="x" />
					<span>No page</span>
				</button>
			</div>
		</>
	);
}

export function CellEditor(props: EditorProps) {
	switch (props.column.type) {
		case "choice":
		case "choices":
			return <ChoiceEditor {...props} />;
		case "date":
			return <DateEditor {...props} />;
		case "file":
			return <FileEditor {...props} />;
		case "page":
			return <PageEditor {...props} />;
		default:
			return <TextEditor {...props} />;
	}
}
