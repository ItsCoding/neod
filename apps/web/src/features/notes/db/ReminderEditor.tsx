// The reminder and the repeat of one to-do, in the entry panel and from its cell. A choice is saved when it is made; a
// typed day or time when its field is left or with Enter, and none of them goes without a word.
import {
	addDays,
	asReminder,
	type DbColumn,
	type DbDateValue,
	type DbEntry,
	type DbReminderValue,
	type DbRepeat,
	dayOfInstant,
	dueInstant,
	instantOf,
	type NotesDbReminders,
	nextOccurrence,
	remindAt,
	sameJson,
	timeOfInstant,
} from "@neo/shared";
import {
	type KeyboardEvent,
	type MutableRefObject,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { formatClock } from "@/lib/format";
import { useNotesApi } from "../queries";
import {
	forgetTyped,
	type Kept,
	keepTyped,
	readTyped,
	useUnsaved,
} from "./kept";
import { NotSaved, Refused } from "./Refused";
import { useSayUnsaved } from "./say-unsaved";
import { writtenDay } from "./written";
import "./reminder.css";

export type ReminderGuard = {
	save(): boolean;
	discard(): void;
	focus(): void;
};

export type ReminderEditorProps = {
	entry: DbEntry;
	column: DbColumn;
	/** The cell. */
	value: unknown;
	/** The entry's due date, or null. */
	due: DbDateValue | null;
	/** neod reminds and repeats by this column. */
	ruling: boolean;
	done: boolean;
	today: string;
	timeZone: string;
	/** False when it could not be done, which was said. `refused` hears what neod says against it later. */
	save(value: unknown, refused?: (message: string) => void): boolean;
	blocked: boolean;
	leave?: MutableRefObject<ReminderGuard | null>;
	keptKey: string;
	keptOf: Omit<Kept, "text" | "was">;
	/** The entry or column is gone: there is no place to keep anything for. */
	lost: boolean;
	/** The page goes elsewhere: what lies over it, a panel or a sheet, closes first. */
	away(): void;
	/** Makes this the column neod reminds and repeats by. */
	take(): void;
	now(): number;
};

/** What the owner types: the day and time of a chosen reminder, and the end of a repeat. */
type Typed = { day?: string; time?: string; until?: string };
const FIELDS = ["day", "time", "until"] as const;

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d\d:\d\d$/;

/** 1 is Monday. */
const weekdayOf = (day: string): number =>
	new Date(`${day}T12:00:00Z`).getUTCDay() || 7;

/** What neod answers about reminders; null until it has, or when it cannot. */
function useReminderStatus(): NotesDbReminders | null {
	const api = useNotesApi();
	const [status, setStatus] = useState<NotesDbReminders | null>(null);
	useEffect(() => {
		let gone = false;
		const ask = () =>
			api.db.reminders().then(
				(now) => {
					if (!gone) setStatus(now);
				},
				() => {},
			);
		void ask();
		// Notifications are switched on in Settings, often in another window.
		window.addEventListener("focus", ask);
		return () => {
			gone = true;
			window.removeEventListener("focus", ask);
		};
	}, [api]);
	return status;
}

function SettingsLink({ away }: { away(): void }) {
	const go = useGo();
	const href = "/settings/notifications";
	return (
		<a
			href={href}
			onClick={(event) => {
				if (event.defaultPrevented || !isPlainClick(event)) return;
				event.preventDefault();
				away();
				go(href);
			}}
		>
			Settings › Notifications
		</a>
	);
}

/** An empty value takes the cell away; parts of a later neod stay. */
const tidy = (value: DbReminderValue): DbReminderValue | undefined =>
	Object.values(value).some((v) => v !== undefined)
		? (Object.fromEntries(
				Object.entries(value).filter(([, v]) => v !== undefined),
			) as DbReminderValue)
		: undefined;

export function ReminderEditor({
	entry,
	value,
	due,
	ruling,
	done,
	today,
	timeZone,
	save,
	blocked,
	leave,
	keptKey,
	keptOf,
	lost,
	away,
	take,
	now,
}: ReminderEditorProps) {
	const say = useSayUnsaved();
	const status = useReminderStatus();
	const dayTime = status?.dayTime ?? "09:00";
	const ids = useId();
	const root = useRef<HTMLDivElement>(null);
	const known = asReminder(value);
	const remind = known?.remind;
	const repeat = known?.repeat;
	const chosen = remind && "at" in remind ? remind.at : undefined;
	/** What the fields show when nothing is typed. */
	const saved: Typed = {
		...(chosen === undefined
			? {}
			: {
					day: dayOfInstant(chosen, timeZone),
					time: timeOfInstant(chosen, timeZone),
				}),
		...(repeat?.until === undefined ? {} : { until: repeat.until }),
	};

	const [kept] = useState(() => {
		const found = readTyped(keptKey);
		return found && { ...found, typed: JSON.parse(found.text) as Typed };
	});
	/** At once, not with the next draw: leaving a field and the popup both save. */
	const typed = useRef<Typed>(kept?.typed ?? {});
	/** Still the kept text, as it was found: only Enter, Save or a new edit saves it. */
	const found = useRef(kept !== undefined);
	const [, redraw] = useState(0);
	const [problem, setProblem] = useState<string | null>(null);
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);

	const unsaved = () =>
		FIELDS.some(
			(f) => typed.current[f] !== undefined && typed.current[f] !== saved[f],
		);
	const forget = (...fields: (keyof Typed)[]) => {
		for (const field of fields) delete typed.current[field];
		if (!FIELDS.some((f) => typed.current[f] !== undefined)) {
			found.current = false;
			forgetTyped(keptKey);
			setProblem(null);
		}
		redraw((n) => n + 1);
	};
	const discard = () => forget(...FIELDS);

	const refused = (sent: Typed, was: string, message: string) => {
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

	/** Saves a new value if it is one. False: not taken, and said by the page. */
	const put = (next: DbReminderValue): boolean => {
		const tidied = tidy(next);
		if (sameJson(tidied ?? null, value ?? null)) return true;
		return save(tidied);
	};
	const whole = (): DbReminderValue =>
		typeof value === "object" && value !== null
			? (value as DbReminderValue)
			: {};

	/** Saves what was typed. False when it cannot be, which is said here. */
	const commit = (asked: boolean): boolean => {
		if (!unsaved()) {
			if (FIELDS.some((f) => typed.current[f] !== undefined)) discard();
			return true;
		}
		// Leaving keeps what was only found again.
		if (found.current && !asked) return true;
		const sent = { ...typed.current };
		const next = { ...whole() };
		if (chosen !== undefined && (sent.day ?? sent.time) !== undefined) {
			const day = sent.day ?? (saved.day as string);
			const time = sent.time ?? (saved.time as string);
			if (!DAY.test(day) || !TIME.test(time)) {
				setProblem("Type a date and a time, or choose another reminder.");
				return false;
			}
			if (day !== saved.day || time !== saved.time)
				next.remind = { ...remind, at: instantOf(day, time, timeZone) };
		}
		if (repeat && sent.until !== undefined) {
			const until = sent.until;
			if (!DAY.test(until)) {
				setProblem("Type an end date, or set “Ends” to Never.");
				return false;
			}
			if (due && until < dayOf(due.end ?? due.start)) {
				setProblem("The end date is before the due date.");
				return false;
			}
			next.repeat = { ...repeat, until };
		}
		if (blocked) {
			setProblem("This cannot be saved now.");
			return false;
		}
		const was = JSON.stringify(saved);
		if (
			!sameJson(next, whole()) &&
			!save(tidy(next), (message) => refused(sent, was, message))
		) {
			setProblem("This could not be saved.");
			return false;
		}
		discard();
		return true;
	};
	const dayOf = (v: string | number): string =>
		typeof v === "string" ? v : dayOfInstant(v, timeZone);

	if (leave)
		leave.current = {
			save: () => commit(false),
			discard,
			focus: () => root.current?.querySelector("select")?.focus(),
		};
	useUnsaved(unsaved);
	const gone = useRef(() => {});
	gone.current = () => {
		if (!unsaved() || found.current || commit(false)) return;
		if (lost) return say.lost(keptOf.what, "It was deleted meanwhile.");
		keepTyped(keptKey, {
			...keptOf,
			text: JSON.stringify(typed.current),
			was: JSON.stringify(saved),
		});
		say.kept(keptOf.what);
	};
	// Before the page's own effects end: the change is then still sent by the page's store.
	useLayoutEffect(() => () => gone.current(), []);

	// What was typed has no field any more: another window chose something else.
	const timed = chosen !== undefined;
	const ends = repeat?.until !== undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: said when a field goes, or is gone as the editor opens
	useEffect(() => {
		const { day, time, until } = typed.current;
		const lostTime = !timed && (day ?? time) !== undefined;
		const lostEnd = !ends && until !== undefined;
		if (!lostTime && !lostEnd) return;
		if (lostTime) forget("day", "time");
		if (lostEnd) forget("until");
		say.lost(
			keptOf.what,
			lostTime
				? "There is no chosen time any more."
				: "The repeat has no end date any more.",
		);
	}, [timed, ends]);

	const chooseRemind = (choice: string) => {
		const next = { ...whole() };
		if (choice === "none") delete next.remind;
		else if (choice === "at") {
			const day = addDays(today, 1);
			next.remind = {
				at: due
					? dueInstant(due, dayTime, timeZone)
					: instantOf(day, dayTime, timeZone),
			};
		} else
			next.remind = {
				before: choice === "day" ? "day" : (Number(choice) as 0 | 10 | 60),
			};
		if (put(next) && choice !== "at") forget("day", "time");
	};
	const dueDay = due ? dayOf(due.end ?? due.start) : today;
	const chooseRepeat = (choice: string) => {
		const next = { ...whole() };
		if (choice === "never") delete next.repeat;
		else {
			const { days, day: _day, ...rest } = repeat ?? { from: "due" as const };
			next.repeat = {
				...rest,
				every: choice === "days" ? "week" : (choice as DbRepeat["every"]),
				...(choice === "days"
					? { days: days?.length ? days : [weekdayOf(dueDay)] }
					: {}),
			};
		}
		if (put(next) && choice === "never") forget("until");
	};
	const changeRepeat = (patch: Partial<DbRepeat>) => {
		if (repeat) put({ ...whole(), repeat: { ...repeat, ...patch } });
	};
	const toggleDay = (day: number) => {
		const days = repeat?.days ?? [];
		const next = days.includes(day)
			? days.filter((d) => d !== day)
			: [...days, day].sort((a, b) => a - b);
		if (next.length) changeRepeat({ days: next });
	};
	const chooseEnd = (choice: string) => {
		if (!repeat) return;
		if (choice === "never") {
			const { until: _until, ...rest } = repeat;
			if (put({ ...whole(), repeat: rest })) forget("until");
			return;
		}
		if (repeat.until !== undefined) return;
		const year = Number(dueDay.slice(0, 4)) + 1;
		const same = dueDay.slice(4);
		changeRepeat({ until: `${year}${same === "-02-29" ? "-02-28" : same}` });
	};

	const occurrence =
		repeat && due && !done && ruling
			? nextOccurrence({
					due,
					value,
					doneAt: instantOf(today, "12:00", timeZone),
					timeZone,
				})
			: null;
	const moment = (at: number) =>
		`${writtenDay(dayOfInstant(at, timeZone))}, ${formatClock(timeOfInstant(at, timeZone))}`;
	const nextWords = () => {
		if (!occurrence) return "";
		const at = occurrence.due.end ?? occurrence.due.start;
		return typeof at === "number" ? moment(at) : writtenDay(at);
	};
	/** When the reminder was for, if that is over: neod does not send it any more. */
	const passed = (() => {
		if (!ruling || !remind || !due || done) return null;
		const at = remindAt(due, remind, dayTime, timeZone);
		const current = now();
		// So long before a due time still to come is sent at once; a chosen time is not caught up on.
		if (at > current) return null;
		if (!("at" in remind) && dueInstant(due, dayTime, timeZone) > current)
			return null;
		return at;
	})();
	const field = (name: keyof Typed, label: string, type: "date" | "time") => (
		<input
			aria-label={label}
			className="control"
			data-remind-field={type === "date" && name === "until" ? undefined : name}
			onBlur={(event) => {
				// The day and time of a chosen reminder are one thing: saved when both are left.
				const to = (event.relatedTarget as HTMLElement | null)?.dataset
					.remindField;
				if (name !== "until" && to && to !== name) return;
				commit(false);
			}}
			onChange={(event) => {
				found.current = false;
				typed.current = { ...typed.current, [name]: event.target.value };
				setProblem(null);
				redraw((n) => n + 1);
			}}
			onKeyDown={(event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					commit(true);
				}
			}}
			type={type}
			value={typed.current[name] ?? saved[name] ?? ""}
		/>
	);
	const remindValue = !remind
		? "none"
		: "at" in remind
			? "at"
			: String(remind.before);
	const repeatValue = !repeat
		? "never"
		: repeat.every === "week" && repeat.days?.length
			? "days"
			: repeat.every;

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: Escape gives up what was not taken, from any of its fields
		<div
			className="db-remind"
			onKeyDown={(event: KeyboardEvent) => {
				if (event.key !== "Escape" || problem === null) return;
				event.preventDefault();
				discard();
			}}
			ref={root}
		>
			{ruling ? null : (
				<>
					<p className="db-remind-note">
						neod reminds and repeats only by the column chosen for this to-do
						list.
					</p>
					<Button
						disabled={blocked}
						onClick={() => {
							take();
							// The button goes with the note: the keyboard stays in the editor.
							document.getElementById(`${ids}-remind`)?.focus();
						}}
						size="sm"
					>
						Use this column for reminders
					</Button>
				</>
			)}
			<label className="label" htmlFor={`${ids}-remind`}>
				Remind me
			</label>
			<select
				className="control"
				data-autofocus={leave ? true : undefined}
				disabled={blocked}
				id={`${ids}-remind`}
				onChange={(event) => chooseRemind(event.target.value)}
				value={remindValue}
			>
				<option value="none">No reminder</option>
				<option value="0">At the due time</option>
				<option value="10">10 minutes before</option>
				<option value="60">1 hour before</option>
				<option value="day">1 day before</option>
				<option value="at">At a time I choose</option>
			</select>
			{chosen === undefined ? null : (
				<div className="db-remind-two">
					{field("day", "Day of the reminder", "date")}
					{field("time", "Time of the reminder", "time")}
				</div>
			)}
			{ruling && remind && !due ? (
				<p className="db-remind-note">
					Set a due date: without one, neod does not remind.
				</p>
			) : null}
			{due && !due.time && remind && !("at" in remind) ? (
				<p className="db-remind-note">
					No time set: neod reminds at {formatClock(dayTime)} on that day. You
					can change this time in Notes settings.
				</p>
			) : null}
			{passed === null ? null : (
				<p className="db-remind-note is-warn">
					The time of this reminder ({moment(passed)}) has passed: nothing is
					sent.
				</p>
			)}
			{remind && status && status.devices === 0 ? (
				<p className="db-remind-note is-warn">
					No device gets notifications yet, so this reminder cannot reach you.{" "}
					<SettingsLink away={away} />
				</p>
			) : null}
			{remind && status && !status.on ? (
				<p className="db-remind-note is-warn">
					Reminders are switched off, so nothing is sent.{" "}
					<SettingsLink away={away} />
				</p>
			) : null}
			<label className="label" htmlFor={`${ids}-repeat`}>
				Repeat
			</label>
			<select
				className="control"
				disabled={blocked}
				id={`${ids}-repeat`}
				onChange={(event) => chooseRepeat(event.target.value)}
				value={repeatValue}
			>
				<option value="never">Never</option>
				<option value="day">Daily</option>
				<option value="week">Weekly</option>
				<option value="days">Chosen weekdays</option>
				<option value="month">Monthly</option>
				<option value="year">Yearly</option>
			</select>
			{repeatValue === "days" ? (
				<fieldset aria-label="Weekdays" className="db-weekdays">
					{WEEKDAYS.map((name, i) => (
						<button
							aria-pressed={repeat?.days?.includes(i + 1) ?? false}
							disabled={blocked}
							key={name}
							onClick={() => toggleDay(i + 1)}
							type="button"
						>
							{name}
						</button>
					))}
				</fieldset>
			) : null}
			{repeat ? (
				<div className="db-remind-two">
					<div>
						<label className="label" htmlFor={`${ids}-ends`}>
							Ends
						</label>
						<select
							className="control"
							disabled={blocked}
							id={`${ids}-ends`}
							onChange={(event) => chooseEnd(event.target.value)}
							value={repeat.until === undefined ? "never" : "on"}
						>
							<option value="never">Never</option>
							<option value="on">On a date</option>
						</select>
					</div>
					<div>
						<label className="label" htmlFor={`${ids}-from`}>
							Count from
						</label>
						<select
							className="control"
							disabled={blocked}
							id={`${ids}-from`}
							onChange={(event) =>
								changeRepeat({ from: event.target.value as "due" | "done" })
							}
							value={repeat.from}
						>
							<option value="due">The due date</option>
							<option value="done">The day it was done</option>
						</select>
					</div>
				</div>
			) : null}
			{repeat?.until === undefined
				? null
				: field("until", "End date of the repeat", "date")}
			{problem ? (
				<Refused onDiscard={discard} problem={problem} />
			) : kept && found.current && unsaved() ? (
				<NotSaved onDiscard={discard} onSave={() => commit(true)} />
			) : null}
			{ruling && repeat && !due ? (
				<p className="db-remind-note">
					Set a due date: without one, nothing repeats.
				</p>
			) : null}
			{occurrence ? (
				<p className="db-remind-next">
					<Icon name="repeat" size="sm" /> Ticking it makes the next one:{" "}
					<b>{nextWords()}</b>. If it is overdue, only one is made, not one for
					every missed day.
					{entry.pageId ? " Its page is not taken along." : ""}
				</p>
			) : repeat?.until !== undefined && due && !done && ruling ? (
				<p className="db-remind-next">
					Ticking it ends the repeat: the next date would be after the end date.
				</p>
			) : null}
			<p className="dim t11">
				The reminder comes as a neod notification and opens this to-do. Finished
				to-dos do not remind.
			</p>
		</div>
	);
}
