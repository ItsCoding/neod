// The editor of one cell, by the type of its column. Typed text stays the editor's own until it is saved, so that a change
// from another device never takes it away; an editor that was only looked at saves nothing.
import {
	asDate,
	type DbColumn,
	type DbCommand,
	type DbDateValue,
	type DbEntry,
	type DbSchema,
	DbThingValue,
	type NoteNode,
	noteFileUrl,
	sameJson,
	TITLE_COLUMN,
} from "@neo/shared";
import clsx from "clsx";
import {
	type KeyboardEvent,
	type MutableRefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useKeepMounted } from "@/lib/window";
import { ThingCard } from "../things/react";
import { statusThing } from "../things/source";
import { Choice, filesOf, rawCell } from "./CellValue";
import { ChoicesPanel } from "./ChoicesPanel";
import { newOption } from "./columns";
import { newDbId } from "./ids";
import { forgetTyped, keepTyped, readTyped, watchUnsaved } from "./kept";
import { MiniMonth } from "./MiniMonth";
import { dayOfInstant, timeOfInstant } from "./model";
import { plainError } from "./plain-error";
import { Refused } from "./Refused";
import { ThingPicker } from "./ThingPicker";
import { checkName, checkTyped } from "./typed";

/** What an editor with typed text answers for when something else is asked for. */
export type EditorGuard = {
	/** Saves what was typed. False when it cannot be, and the editor stays. */
	save(): boolean;
	/** Gives up what was typed. */
	discard(): void;
	/** Brings the keyboard back to the field. */
	focus(): void;
};

export type EditorProps = {
	entry: DbEntry;
	column: DbColumn;
	pages: readonly NoteNode[];
	today: string;
	/** Saves a value (undefined: empty). False when it could not be done, which was said. */
	save(value: unknown): boolean;
	/** Changes of the choices, alone or with the value of the cell. */
	change(commands: DbCommand[]): boolean;
	/** Nothing can be changed just now; the popup says why. */
	blocked: boolean;
	close(): void;
	/** Set by an editor with typed text. */
	leave: MutableRefObject<EditorGuard | null>;
	/** What typed text is kept under, if the editor has to go without saving it. */
	keptKey: string;
	/** The entry or column is gone: there is no place to keep anything for. */
	lost: boolean;
	/** Says that typed text was kept. */
	onKept(): void;
	upload(file: File): Promise<{ fileId: string; name: string }>;
	notify(message: string): void;
	/** The value now, for a save that ends later. */
	current(): unknown;
	/** For what a column says about others: a status follows thing columns. */
	schema: DbSchema;
};

const labelOf = (column: DbColumn, entry: DbEntry) =>
	`${column.name} of ${entry.title}`;

/** Runs `gone` with the latest state when the editor goes, however it goes. */
function useOnGone(gone: () => void) {
	const latest = useRef(gone);
	latest.current = gone;
	// Before the page's own effects end: the change is then still sent by the page's store.
	useLayoutEffect(() => () => latest.current(), []);
}

/** Has the browser ask before this window goes, while `unsaved` says so. */
function useUnsaved(unsaved: () => boolean) {
	const latest = useRef(unsaved);
	latest.current = unsaved;
	useEffect(() => watchUnsaved(() => latest.current()), []);
}

function TextEditor({
	entry,
	column,
	save,
	close,
	leave,
	blocked,
	keptKey,
	lost,
	onKept,
	current,
}: EditorProps) {
	const value = rawCell(entry, column);
	const [initial] = useState(() => (value === undefined ? "" : String(value)));
	const [draft, setDraft] = useState(() => readTyped(keptKey) ?? initial);
	const [problem, setProblem] = useState<string | null>(() => {
		const checked = checkTyped(column, draft);
		return draft === initial || checked.ok ? null : checked.message;
	});
	const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
	/** What is saved, as far as this editor knows. */
	const base = useRef(initial);
	const touched = useRef(false);
	const multiline = column.type === "text" && column.id !== TITLE_COLUMN;

	const commit = (): boolean => {
		if (draft === base.current) {
			forgetTyped(keptKey);
			return true;
		}
		const checked = checkTyped(column, draft);
		if (!checked.ok) {
			setProblem(checked.message);
			return false;
		}
		// Why nothing can be changed stands above.
		if (blocked) return false;
		if (!save(checked.value)) {
			setProblem("This could not be saved.");
			return false;
		}
		base.current = draft;
		forgetTyped(keptKey);
		return true;
	};
	const discard = () => {
		touched.current = false;
		forgetTyped(keptKey);
	};
	leave.current = {
		save: commit,
		discard,
		focus: () => field.current?.focus(),
	};
	useUnsaved(() => {
		if (draft === base.current) return false;
		const checked = checkTyped(column, draft);
		if (!checked.ok) return true;
		const now = column.type === "number" ? current() : (current() ?? "");
		return !sameJson(
			checked.value ?? (column.type === "number" ? null : ""),
			now ?? null,
		);
	});
	useOnGone(() => {
		if (!touched.current || draft === base.current || commit()) return;
		if (lost) return;
		keepTyped(keptKey, draft);
		onKept();
	});
	const submit = () => {
		if (commit()) close();
	};
	const props = {
		"aria-label": labelOf(column, entry),
		className: "control db-input",
		"data-autofocus": true,
		ref: field,
		value: draft,
		onChange: (event: { target: { value: string } }) => {
			touched.current = true;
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
				<Refused
					onDiscard={() => {
						discard();
						close();
					}}
					problem={problem}
				/>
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
export function arrows(event: KeyboardEvent<HTMLDivElement>) {
	const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
	if (!step) return;
	event.preventDefault();
	const all = [
		...event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'),
	];
	const at = all.indexOf(document.activeElement as HTMLElement);
	all[(at + step + all.length) % all.length]?.focus();
}

function ChoiceEditor(props: EditorProps) {
	const { entry, column, save, close, change, blocked, leave } = props;
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	const [problem, setProblem] = useState<string | null>(null);
	const newField = useRef<HTMLInputElement>(null);
	const touched = useRef(false);
	/** The panel of the choices saves its own typed names. */
	const inPanel = useRef<(() => unknown) | null>(null);
	const several = column.type === "choices";
	const editButton = useRef<HTMLButtonElement>(null);
	const back = useRef(false);
	// The panel of the choices is gone with the focus it had: back to what led there.
	useEffect(() => {
		if (editing || !back.current) return;
		back.current = false;
		editButton.current?.focus();
	}, [editing]);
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

	/** Adds the typed choice and picks it, in one change. */
	const add = (): boolean => {
		if (blocked) return false;
		const option = newOption(options, draft, newDbId);
		if (!option) return true;
		const name = checkName(draft);
		if (!name.ok) {
			setProblem(name.message);
			return false;
		}
		const rest = chosen.filter((c): c is string => typeof c === "string");
		const next = several ? [...new Set([...rest, option.id])] : option.id;
		const done = change([
			...(options.includes(option)
				? []
				: [{ op: "option.add" as const, column: column.id, option }]),
			{ op: "entry.set", entry: entry.id, column: column.id, value: next },
		]);
		if (done) {
			touched.current = false;
			setDraft("");
		}
		return done;
	};
	const submit = () => {
		if (draft.trim() && add() && !several) close();
	};
	/** A name typed in the panel of the choices and not saved. */
	const panelTyped = useRef(false);
	useUnsaved(() => (editing ? panelTyped.current : draft.trim() !== ""));
	useOnGone(() => {
		if (touched.current && draft.trim()) add();
	});
	leave.current = {
		save: () =>
			editing ? inPanel.current?.() !== false : !draft.trim() || add(),
		discard: () => {
			touched.current = false;
		},
		focus: () => newField.current?.focus(),
	};

	if (editing)
		return (
			<ChoicesPanel
				blocked={blocked}
				change={change}
				column={column}
				leave={inPanel}
				typedRef={panelTyped}
				onDone={() => {
					inPanel.current = null;
					back.current = true;
					setEditing(false);
				}}
				start={chosen[0]}
			/>
		);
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
			<div className="db-edit">
				<div className="db-edit-row">
					<input
						aria-label="New choice"
						className="control db-input"
						onChange={(event) => {
							touched.current = true;
							setDraft(event.target.value);
							setProblem(null);
						}}
						onKeyDown={(event) => {
							if (event.key !== "Enter" || event.nativeEvent.isComposing)
								return;
							event.preventDefault();
							submit();
						}}
						placeholder="New choice"
						ref={newField}
						value={draft}
					/>
					<Button disabled={blocked} onClick={submit} size="sm">
						Add
					</Button>
				</div>
				{problem ? (
					<Refused
						onDiscard={() => {
							touched.current = false;
							setDraft("");
							setProblem(null);
						}}
						problem={problem}
					/>
				) : null}
			</div>
			<div className="menu-sep" />
			<button
				className="menu-item"
				onClick={() => setEditing(true)}
				ref={editButton}
				type="button"
			>
				<Icon name="tag" />
				<span>Edit choices and colours</span>
			</button>
		</>
	);
}

/** The instant of a plain day at a time of day, in this device's time zone. */
const instant = (day: string, time: string): number =>
	new Date(`${day}T${time}:00`).getTime();

/**
 * A time, saved when it is left or with Enter, and only if it was typed here: one that another device sets shows as soon
 * as the field is not being used.
 */
function TimeInput({
	label,
	value,
	typed,
	onType,
	save,
}: {
	label: string;
	value: string;
	/** Typed here and not saved; undefined: nothing. */
	typed: string | undefined;
	onType(value: string | undefined): void;
	save(): void;
}) {
	const [used, setUsed] = useState(false);
	/** What the field showed when it was taken up. */
	const [before, setBefore] = useState(value);
	const commit = () => {
		if (typed === before) onType(undefined);
		else save();
	};
	return (
		<input
			aria-label={label}
			className="control"
			onBlur={() => {
				commit();
				setUsed(false);
			}}
			onChange={(e) => onType(e.target.value)}
			onFocus={() => {
				setBefore(value);
				setUsed(true);
			}}
			onKeyDown={(e) => {
				if (e.key === "Enter") commit();
			}}
			type="time"
			value={typed ?? (used ? before : value)}
		/>
	);
}

const END_BEFORE = "The end is before the start.";

type Times = { start?: string; end?: string };

function DateEditor({
	entry,
	column,
	today,
	save,
	close,
	leave,
	blocked,
}: EditorProps) {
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

	/** Typed times that are not saved. At once, not with the next draw: leaving a field and the popup both save. */
	const typed = useRef<Times>({});
	const timeFields = useRef<HTMLDivElement>(null);
	const [, redraw] = useState(0);
	const [problem, setProblem] = useState<string | null>(null);

	/** Puts days and times together; an end before the start (the start was moved past it) moves along. */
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
			if (
				times
					? instant(day, times.end) < instant(from, times.start)
					: day < from
			) {
				setProblem(END_BEFORE);
				return;
			}
		} else {
			from = day;
			if (to !== undefined && to < day) to = day;
		}
		setProblem(null);
		const more = times !== null || to !== undefined;
		if (save(build({ start: from, end: to }, times)) && !more) close();
	};

	const onType = (which: keyof Times, value: string | undefined) => {
		typed.current = { ...typed.current, [which]: value };
		setProblem(null);
		redraw((n) => n + 1);
	};
	const discard = () => {
		typed.current = {};
	};
	/** Saves what was typed into the times. False when it cannot be, which is said. */
	const commit = (): boolean => {
		if (!start || !times) return true;
		const read = (which: keyof Times) => {
			const value = typed.current[which];
			return value && /^\d\d:\d\d$/.test(value) ? value : undefined;
		};
		const next = {
			start: read("start") ?? times.start,
			end: read("end") ?? times.end,
		};
		if (next.start === times.start && next.end === times.end) {
			discard();
			return true;
		}
		if (
			read("end") &&
			end !== undefined &&
			instant(end, next.end) < instant(start, next.start)
		) {
			setProblem(END_BEFORE);
			return false;
		}
		if (blocked || !save(build({ start, end }, next))) return false;
		discard();
		return true;
	};
	leave.current = {
		save: commit,
		discard,
		focus: () =>
			timeFields.current
				?.querySelector<HTMLElement>('[aria-label="End time"]')
				?.focus(),
	};
	useUnsaved(() =>
		(["start", "end"] as const).some((which) => {
			const value = typed.current[which];
			return value !== undefined && value !== times?.[which];
		}),
	);
	useOnGone(() => {
		commit();
	});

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
			{problem ? (
				typed.current.end === undefined ? (
					<p className="err db-note" role="alert">
						{problem}
					</p>
				) : (
					<div className="db-edit">
						<Refused
							onDiscard={() => {
								discard();
								close();
							}}
							problem={problem}
						/>
					</div>
				)
			) : null}
			<div className="menu-sep" />
			{date?.time ? (
				<div className="db-times" ref={timeFields}>
					<TimeInput
						label="Start time"
						onType={(value) => onType("start", value)}
						save={commit}
						typed={typed.current.start}
						value={timeOf("start")}
					/>
					{end !== undefined ? (
						<TimeInput
							label="End time"
							onType={(value) => onType("end", value)}
							save={commit}
							typed={typed.current.end}
							value={timeOf("end")}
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
				notify(plainError(error));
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

function StatusCard({ entry, column, schema }: EditorProps) {
	const thing = statusThing(schema, entry, column);
	return (
		<>
			<div className="menu-h">Read only. It comes from neod.</div>
			{thing ? (
				<ThingCard autoFocus value={thing} />
			) : (
				<p className="dim db-note">
					Nothing to show a status of. Choose a neod thing in this line first.
				</p>
			)}
		</>
	);
}

export function CellEditor(props: EditorProps) {
	switch (props.column.type) {
		case "thing": {
			// Only to look at: the card.
			if (!props.blocked) return <ThingPicker {...props} />;
			const thing = DbThingValue.safeParse(rawCell(props.entry, props.column));
			return thing.success ? (
				<ThingCard autoFocus value={thing.data} />
			) : (
				<p className="dim db-note">Empty</p>
			);
		}
		case "status":
			return <StatusCard {...props} />;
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
