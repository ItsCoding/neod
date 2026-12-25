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
	dayOfInstant,
	dbDone,
	dbDueColumn,
	dbReminderColumn,
	instantOf,
	isDone,
	type NoteNode,
	noteFileUrl,
	sameJson,
	TITLE_COLUMN,
	timeOfInstant,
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
import { deviceTimeZone } from "@/lib/format";
import { useKeepMounted } from "@/lib/window";
import { ThingCard } from "../things/react";
import { statusThing } from "../things/source";
import { Choice, filesOf, rawCell } from "./CellValue";
import { ChoicesPanel } from "./ChoicesPanel";
import { newOption } from "./columns";
import { newDbId } from "./ids";
import {
	forgetTyped,
	type Kept,
	keepTyped,
	readTyped,
	useUnsaved,
} from "./kept";
import { MiniMonth } from "./MiniMonth";
import { plainError } from "./plain-error";
import { NotSaved, Refused } from "./Refused";
import { ReminderEditor } from "./ReminderEditor";
import { useSayUnsaved } from "./say-unsaved";
import { ThingPicker } from "./ThingPicker";
import { checkTyped } from "./typed";
import { type Leave, useTypedName } from "./typed-name";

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
	/** The server's day and zone; its name, for who is in another zone. */
	today: string;
	timeZone: string;
	serverName: string | undefined;
	/**
	 * Saves a value (undefined: empty). False when it could not be done, which was said. With `refused`, what neod says
	 * against it later comes there, and saying it is then the editor's.
	 */
	save(value: unknown, refused?: (message: string) => void): boolean;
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
	/** What kept text is filed under: the database, what it is, and what it is typed into. */
	keptOf: Omit<Kept, "text" | "was">;
	upload(file: File): Promise<{ fileId: string; name: string }>;
	notify(message: string): void;
	/** The value now, for a save that ends later. */
	current(): unknown;
	/** The page goes elsewhere: the popup and the panel under it close first. */
	away(): void;
	/** Makes a column the one neod reminds and repeats by. */
	take(column: string): void;
	now(): number;
	/** For what a column says about others: a status follows thing columns. */
	schema: DbSchema;
};

/** The name of a zone as this browser writes it: "Asia/Calcutta" and "Asia/Kolkata" are one. */
const canonicalZone = (timeZone: string): string => {
	try {
		return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions()
			.timeZone;
	} catch {
		return timeZone;
	}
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

function TextEditor({
	entry,
	column,
	save,
	close,
	leave,
	blocked,
	keptKey,
	keptOf,
	lost,
	current,
}: EditorProps) {
	const say = useSayUnsaved();
	const value = rawCell(entry, column);
	const [initial] = useState(() => (value === undefined ? "" : String(value)));
	const [start] = useState(() => {
		// Saved meanwhile, here or elsewhere: nothing to keep.
		if (readTyped(keptKey)?.text === initial) forgetTyped(keptKey);
		return readTyped(keptKey);
	});
	const [draft, setDraft] = useState(start?.text ?? initial);
	/** Still the kept value, as it was found: only Enter, Save or a new edit saves it. */
	const [found, setFound] = useState(start !== undefined);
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
		setFound(false);
		forgetTyped(keptKey);
		return true;
	};
	const discard = () => {
		touched.current = false;
		forgetTyped(keptKey);
	};
	/** Leaving the editor saves what was typed in it, not what was only found again. */
	const leaving = () => found || commit();
	leave.current = {
		save: leaving,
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
		if (lost) return say.lost(keptOf.what, "It was deleted meanwhile.", draft);
		keepTyped(keptKey, { ...keptOf, text: draft, was: base.current });
		say.kept(keptOf.what);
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
			setFound(false);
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
			) : start && found ? (
				<NotSaved
					now={
						start.was === initial ? null : String(rawCell(entry, column) ?? "")
					}
					onDiscard={() => {
						discard();
						close();
					}}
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
	const { entry, column, save, close, change, blocked, leave, keptOf, lost } =
		props;
	const [editing, setEditing] = useState(false);
	const newField = useRef<HTMLInputElement>(null);
	/** The panel of the choices saves its own typed names. */
	const inPanel = useRef<Leave | null>(null);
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
	const add = (name: string): boolean => {
		const option = newOption(options, name, newDbId);
		if (!option) return true;
		const rest = chosen.filter((c): c is string => typeof c === "string");
		const next = several ? [...new Set([...rest, option.id])] : option.id;
		return change([
			...(options.includes(option)
				? []
				: [{ op: "option.add" as const, column: column.id, option }]),
			{ op: "entry.set", entry: entry.id, column: column.id, value: next },
		]);
	};
	const fresh = useTypedName({
		keptKey: `name:${keptOf.databaseId}:option-new:${column.id}`,
		saved: "",
		of: {
			databaseId: keptOf.databaseId,
			what: `a new choice of “${column.name}”`,
			column: column.id,
			type: column.type,
		},
		blocked,
		gone: lost,
		save: add,
	});
	const submit = () => {
		if (!fresh.draft.trim() || !fresh.submit()) return;
		if (several) fresh.discard();
		else close();
	};
	leave.current = {
		save: () => (editing ? inPanel.current?.() !== false : fresh.leave()),
		discard: () => {
			fresh.discard();
			inPanel.current?.discard?.();
		},
		focus: () => newField.current?.focus(),
	};

	if (editing)
		return (
			<ChoicesPanel
				blocked={blocked}
				change={change}
				column={column}
				databaseId={keptOf.databaseId}
				leave={inPanel}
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
						onChange={(event) => fresh.type(event.target.value)}
						onKeyDown={(event) => {
							if (event.key !== "Enter" || event.nativeEvent.isComposing)
								return;
							event.preventDefault();
							submit();
						}}
						placeholder="New choice"
						ref={newField}
						value={fresh.draft}
					/>
					<Button disabled={blocked} onClick={submit} size="sm">
						Add
					</Button>
				</div>
				{fresh.problem ? (
					<Refused onDiscard={fresh.discard} problem={fresh.problem} />
				) : fresh.found ? (
					<NotSaved onDiscard={fresh.discard} />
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
	unsaved,
}: {
	label: string;
	value: string;
	/** Typed here and not saved; undefined: nothing. */
	typed: string | undefined;
	onType(value: string | undefined): void;
	/** `asked`: Enter, not just leaving the field. False: what was typed is not saved, which the editor says. */
	save(asked: boolean): boolean;
	/** What was typed was not taken: it stays, however often the field is left. */
	unsaved: boolean;
}) {
	const [used, setUsed] = useState(false);
	/** What the field showed when it was taken up. */
	const [before, setBefore] = useState(value);
	const commit = (asked: boolean) => {
		if (typed === before && !unsaved) onType(undefined);
		// The field keeps what was saved, though it still has the keyboard; not what was not taken.
		else if (save(asked) && typed !== undefined) setBefore(typed);
	};
	return (
		<input
			aria-label={label}
			className="control"
			onBlur={() => {
				commit(false);
				setUsed(false);
			}}
			onChange={(e) => onType(e.target.value)}
			onFocus={() => {
				setBefore(value);
				setUsed(true);
			}}
			onKeyDown={(e) => {
				if (e.key === "Enter") commit(true);
			}}
			type="time"
			value={typed ?? (used ? before : value)}
		/>
	);
}

const END_BEFORE = "The end is before the start.";
const NO_TIME = "Type a time, or switch “With a time” off.";

type Times = { start?: string; end?: string };

function DateEditor({
	entry,
	column,
	today,
	timeZone,
	serverName,
	save,
	close,
	leave,
	blocked,
	keptKey,
	keptOf,
	lost,
}: EditorProps) {
	const say = useSayUnsaved();
	const date = asDate(rawCell(entry, column));
	const [target, setTarget] = useState<"start" | "end">("start");
	const dayOf = (v: string | number | undefined) =>
		v === undefined
			? undefined
			: typeof v === "string"
				? v
				: dayOfInstant(v, timeZone);
	const start = dayOf(date?.start);
	const end = dayOf(date?.end);
	const timeOf = (which: "start" | "end") => {
		const v = date?.[which];
		return typeof v === "number" ? timeOfInstant(v, timeZone) : "09:00";
	};
	/**
	 * The instant of a day and time on the server's clock. A day and time that did not change keep their instant: in the
	 * hour that is there twice, it may be the second one.
	 */
	const instant = (which: "start" | "end", day: string, time: string) => {
		const was = date?.[which];
		return typeof was === "number" &&
			dayOfInstant(was, timeZone) === day &&
			timeOfInstant(was, timeZone) === time
			? was
			: instantOf(day, time, timeZone);
	};
	const elsewhere = canonicalZone(deviceTimeZone()) !== canonicalZone(timeZone);

	/** Typed times that are not saved. At once, not with the next draw: leaving a field and the popup both save. */
	const [kept] = useState(() => {
		const found = readTyped(keptKey);
		return found && { ...found, times: JSON.parse(found.text) as Times };
	});
	const typed = useRef<Times>(kept?.times ?? {});
	/** Still the kept times, as they were found: only Enter, Save or a new edit saves them. */
	const found = useRef(kept !== undefined);
	const timeFields = useRef<HTMLDivElement>(null);
	const [, redraw] = useState(0);
	const [problem, setProblem] = useState<string | null>(null);
	/** False once the editor has gone: an answer of neod that comes then finds no field. */
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);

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
		const from = instant("start", days.start, times.start);
		if (days.end === undefined) return { time: true, start: from };
		return {
			time: true,
			start: from,
			end: Math.max(from, instant("end", days.end, times.end)),
		};
	};
	const times = date?.time
		? { start: timeOf("start"), end: timeOf("end") }
		: null;

	/** A typed time that is not what is saved. */
	const unsaved = () =>
		(["start", "end"] as const).some((which) => {
			const value = typed.current[which];
			return value !== undefined && value !== times?.[which];
		});

	// What was typed has no field any more: another window took the time or the end away.
	const timed = times !== null;
	const ends = end !== undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: said when a field goes, or is gone as the editor opens
	useEffect(() => {
		const { start: from, end: to } = typed.current;
		if (timed ? ends || to === undefined : (from ?? to) === undefined) return;
		if (timed) typed.current = { start: from };
		else typed.current = {};
		if (typed.current.start === undefined) forgetTyped(keptKey);
		setProblem(null);
		say.lost(
			keptOf.what,
			timed
				? "The date has no end any more."
				: "The date has no time any more.",
		);
	}, [timed, ends]);

	const pick = (day: string) => {
		let from = start ?? day;
		let to = end;
		if (target === "end" && to !== undefined) {
			to = day;
			if (
				times
					? instant("end", day, times.end) < instant("start", from, times.start)
					: day < from
			) {
				setProblem(END_BEFORE);
				return;
			}
		} else {
			from = day;
			if (to !== undefined && to < day) to = day;
		}
		// A time that was not taken keeps its reason.
		if (!unsaved()) setProblem(null);
		const more = times !== null || to !== undefined;
		if (save(build({ start: from, end: to }, times)) && !more) close();
	};

	const onType = (which: keyof Times, value: string | undefined) => {
		found.current = false;
		typed.current = { ...typed.current, [which]: value };
		setProblem(null);
		redraw((n) => n + 1);
	};
	const discard = () => {
		found.current = false;
		typed.current = {};
		forgetTyped(keptKey);
		redraw((n) => n + 1);
	};
	/** neod did not take these times: they are back in their fields, or kept for the next time the editor is open. */
	const refused = (sent: Times, was: string, message: string) => {
		if (alive.current) {
			found.current = false;
			typed.current = { ...sent, ...typed.current };
			setProblem(message);
			redraw((n) => n + 1);
			return;
		}
		keepTyped(keptKey, { ...keptOf, text: JSON.stringify(sent), was });
		say.refused(keptOf.what, message);
	};
	/** Saves what was typed into the times. False when it cannot be, which is said. */
	const commit = (asked: boolean): boolean => {
		if (!start || !times) return true;
		// Leaving keeps what was only found again.
		if (found.current && !asked) return true;
		const read = (which: keyof Times) => {
			const value = typed.current[which];
			return value && /^\d\d:\d\d$/.test(value) ? value : undefined;
		};
		if (
			typed.current.start === "" ||
			(typed.current.end === "" && end !== undefined)
		) {
			setProblem(NO_TIME);
			return false;
		}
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
			instant("end", end, next.end) < instant("start", start, next.start)
		) {
			setProblem(END_BEFORE);
			return false;
		}
		const sent = { ...typed.current };
		const was = JSON.stringify(times);
		if (blocked) {
			setProblem("This cannot be saved now.");
			return false;
		}
		const taken = save(build({ start, end }, next), (message) =>
			refused(sent, was, message),
		);
		if (!taken) {
			setProblem("This could not be saved.");
			return false;
		}
		setProblem(null);
		discard();
		return true;
	};
	leave.current = {
		save: () => commit(false),
		discard,
		focus: () =>
			timeFields.current
				?.querySelector<HTMLElement>('[aria-label="End time"]')
				?.focus(),
	};
	useUnsaved(unsaved);
	useOnGone(() => {
		if (found.current || !times || !unsaved() || commit(false)) return;
		if (lost) return say.lost(keptOf.what, "It was deleted meanwhile.");
		keepTyped(keptKey, {
			...keptOf,
			text: JSON.stringify(typed.current),
			was: JSON.stringify(times),
		});
		say.kept(keptOf.what);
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
				typed.current.start === undefined && typed.current.end === undefined ? (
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
			{elsewhere ? (
				<p className="dim t11 db-note">
					Times are those of {serverName ?? "the server"} ({timeZone}).
				</p>
			) : null}
			{kept && found.current && times ? (
				<div className="db-edit">
					<NotSaved
						now={
							kept.was === JSON.stringify(times)
								? null
								: end === undefined
									? times.start
									: `${times.start} to ${times.end}`
						}
						onDiscard={discard}
						onSave={() => {
							if (commit(true)) close();
						}}
					/>
				</div>
			) : null}
			<div className="menu-sep" />
			{date?.time ? (
				<div className="db-times" ref={timeFields}>
					<TimeInput
						label="Start time"
						onType={(value) => onType("start", value)}
						save={commit}
						typed={typed.current.start}
						unsaved={problem !== null}
						value={timeOf("start")}
					/>
					{end !== undefined ? (
						<TimeInput
							label="End time"
							onType={(value) => onType("end", value)}
							save={commit}
							typed={typed.current.end}
							unsaved={problem !== null}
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
							const on = event.target.checked;
							const taken = save(
								build(
									{ start: from, end },
									on ? { start: "09:00", end: "10:00" } : null,
								),
							);
							// Without a time there is nothing typed into one any more.
							if (taken && !on) {
								discard();
								setProblem(null);
							}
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
							const taken = save(
								build({ start: from, end: on ? from : undefined }, times),
							);
							if (!taken) return;
							if (!on) typed.current = { start: typed.current.start };
							if (!unsaved()) setProblem(null);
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
						if (!save(undefined)) return;
						discard();
						close();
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

/** The reminder column's editor, with what the entry's other cells say about it. */
function ReminderCell(props: EditorProps) {
	const { entry, column, schema } = props;
	const due = dbDueColumn(schema);
	const done = dbDone(schema);
	return (
		<div className="db-edit">
			<ReminderEditor
				{...props}
				done={done.ok && isDone(done, entry)}
				due={due ? asDate(entry.values[due.id]) : null}
				ruling={dbReminderColumn(schema)?.id === column.id}
				take={() => props.take(column.id)}
				value={rawCell(entry, column)}
			/>
		</div>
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
		case "reminder":
			return <ReminderCell {...props} />;
		case "page":
			return <PageEditor {...props} />;
		default:
			return <TextEditor {...props} />;
	}
}
