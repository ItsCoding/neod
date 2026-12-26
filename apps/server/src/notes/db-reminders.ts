import { readFileSync, renameSync, writeFileSync } from "node:fs";
import {
	asDate,
	asReminder,
	DB_DAY_TIME,
	type DbDateValue,
	type DbSchema,
	dbDone,
	dbDueColumn,
	dbReminderColumn,
	dueInstant,
	NOTIFY_NOTES_KEY_PREFIX,
	NOTIFY_NOTES_MAX_PER_HOUR,
	type NotesDbReminders,
	NotesDbReminderTimeInput,
	remindAt,
	reminderText,
	remindKey,
} from "@neo/shared";
import { hostZone } from "../backups/time.js";
import type { Db } from "../db/open.js";
import type { NotifyEvent, NotifyService } from "../notify/service.js";
import { createScheduler } from "../schedule/scheduler.js";
import { createScheduleStore, type ScheduleRow } from "../schedule/store.js";
import type { NotesChange, NotesEvents } from "./events.js";
import { storedJson } from "./stored.js";

// Reminders of to-dos. Every entry that will remind has a row in the scheduler's table, worked out from the entry and kept
// in step with it: in the same transaction as a change of entries, after a change of the pages (trash, restore, delete),
// and for everything once after a start. A row is claimed before its message is sent, and its key holds the entry, the
// due date and the reminder: two looks at once, a restart, a clock set back or an older database send nothing twice. What
// cannot be said at its time is said later, alone or counted into one message.
//
// The database can be one of a backup that was put back, which knows nothing of what was sent since. So the time of the
// latest reminder sent is also written beside the database, where no restore writes.

const KIND = "notes.reminder";
const DAY_TIME_KEY = "notes.reminder.time";
const MARK_KEY = "notes.reminder.mark";
const HOUR = 3_600_000;
/** What is older than this is not said one by one. */
const MISSED_AFTER = 24 * HOUR;
/** As the other messages: tried again so long after, three times. */
const RETRY_MS = 15 * 60_000;
const RETRIES = 3;
/** Longer than one message can take: 20 devices, ten seconds each. What is claimed so long and not finished is lost. */
const SENDING_MS = 5 * 60_000;
/** Claimed rows that nothing wants any more are kept this long. */
const KEPT_MS = 90 * 24 * HOUR;
/** So many entries of a database are compared before others get their turn. */
const SLICE = 500;

export type ReminderMessage = NotifyEvent;

export type ReminderNotify = Pick<
	NotifyService,
	"send" | "deviceCount" | "eventOn" | "notesSentSince" | "onDeviceAdded"
>;

export interface Reminders {
	/** Entries of a database changed, or ("all") what says which of them remind. Also inside a transaction. */
	follow(databaseId: string, entryIds: readonly string[] | "all"): void;
	status(): NotesDbReminders;
	setDayTime(time: string): NotesDbReminders;
	/** Compares everything once, then starts the timer. */
	start(): Promise<void>;
	stop(): void;
	/** Sends what is due now. */
	run(): Promise<void>;
}

interface List {
	title: string;
	schema: DbSchema;
	done: string;
	option: string | undefined;
	due: string;
	reminder: string;
}

interface Wanted {
	key: string;
	at: number;
	dueAt: number;
	/** At a time the owner chose, not so long before the due time. */
	chosen: boolean;
	date: DbDateValue;
	value: unknown;
	entryId: string;
}

interface EntryRow {
	id: string;
	title: string;
	data: string;
}

/** A message that was claimed and waits to be sent, with what it needs to be tried again. */
interface Claimed {
	row: ScheduleRow;
	title: string;
	body: string;
	href: string;
	tag: string;
}

const tries = (result: string | null): number =>
	Number(/^retry:(\d+)$/.exec(result ?? "")?.[1] ?? 0);

export function createReminders(deps: {
	db: Db;
	clock: () => number;
	/** The server's zone. */
	timeZone?: string;
	notify: ReminderNotify;
	events?: NotesEvents;
	/** A file beside the database that no restore of it writes. */
	markFile?: string;
	onError?: (what: string, error: unknown) => void;
}): Reminders {
	const { db, clock, notify } = deps;
	const timeZone = deps.timeZone ?? hostZone();
	const client = db.$client;
	const store = createScheduleStore(db);
	const scheduler = createScheduler({
		clock,
		store,
		...(deps.onError ? { onError: deps.onError } : {}),
	});

	const setting = (key: string): string | undefined =>
		client
			.prepare("select value from setting where key = ?")
			.pluck()
			.get(key) as string | undefined;
	const saveSetting = (key: string, value: unknown) =>
		client
			.prepare(
				`insert into setting (key, value, updated_at) values (?, ?, ?)
					on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
			)
			.run(key, JSON.stringify(value), clock());
	const dayTime = (): string => {
		const stored = setting(DAY_TIME_KEY);
		const time = NotesDbReminderTimeInput.safeParse({
			time: stored === undefined ? undefined : JSON.parse(stored),
		});
		return time.success ? time.data.time : DB_DAY_TIME;
	};

	/** A database whose entries can remind, or null: gone, in the trash, or without one of the three roles. */
	/** A damaged row is left out and said once, by its id alone: what it holds is the owner's. */
	const reported = new Set<string>();
	const damaged = (what: string, id: string) => {
		if (reported.has(`${what} ${id}`)) return;
		reported.add(`${what} ${id}`);
		deps.onError?.(
			`reminders: the stored ${what} of ${id} is damaged`,
			new Error("damaged"),
		);
	};

	const listOf = (databaseId: string): List | null => {
		const row = client
			.prepare(
				`select n.title, d.schema from note_database d join note n on n.id = d.note_id
					where d.note_id = ? and n.trashed_at is null`,
			)
			.get(databaseId) as { title: string; schema: string } | undefined;
		if (!row) return null;
		try {
			const schema = storedJson<DbSchema>(row.schema, "database", databaseId);
			const done = dbDone(schema);
			const due = dbDueColumn(schema);
			const reminder = dbReminderColumn(schema);
			if (!done.ok || !due || !reminder) return null;
			return {
				title: row.title,
				schema,
				done: done.column.id,
				option: done.option,
				due: due.id,
				reminder: reminder.id,
			};
		} catch {
			damaged("database", databaseId);
			return null;
		}
	};

	/**
	 * The entries that could remind: live, open, with a date and a reminder cell. All of them, one of them, or a slice by
	 * their ids.
	 */
	const candidates = (
		databaseId: string,
		list: List,
		entryId?: string,
		after?: string,
	): EntryRow[] =>
		client
			.prepare(
				`select id, title, data from note_entry where database_id = @id and deleted_at is null
					${entryId === undefined ? "" : "and id = @entry"}
					and case when json_valid(data) then json_extract(data, @due) is not null
						and json_extract(data, @reminder) is not null
						and json_extract(data, @done) is not @value else 0 end
					${after === undefined ? "" : `and id > @after order by id limit ${SLICE}`}`,
			)
			.all({
				id: databaseId,
				due: `$."${list.due}"`,
				reminder: `$."${list.reminder}"`,
				done: `$."${list.done}"`,
				// A tick is read back as 1.
				value: list.option ?? 1,
				...(entryId === undefined ? {} : { entry: entryId }),
				...(after === undefined ? {} : { after }),
			}) as EntryRow[];

	const wantedOf = (
		databaseId: string,
		list: List,
		row: EntryRow,
		time: string,
	): Wanted | null => {
		try {
			const values: Record<string, unknown> = {
				...storedJson<Record<string, unknown>>(row.data, "values", row.id),
			};
			const date = asDate(values[list.due]);
			const value = values[list.reminder];
			const remind = asReminder(value)?.remind;
			// Something is there and is no date, or no reminder: said once, as other damage.
			if (!date) damaged("values", row.id);
			if (!date || !remind) return null;
			return {
				key: remindKey(databaseId, row.id, date, remind),
				at: remindAt(date, remind, time, timeZone),
				dueAt: dueInstant(date, time, timeZone),
				chosen: "at" in remind,
				date,
				value,
				entryId: row.id,
			};
		} catch {
			damaged("values", row.id);
			return null;
		}
	};

	/**
	 * Brings the rows of some entries in step. `live`: a change just made, so a date that is over by now was never missed,
	 * and a chosen time that has passed is not caught up on. Otherwise (at a start) such a row is one that was, and is said.
	 */
	const match = (
		databaseId: string,
		existing: readonly ScheduleRow[],
		wanted: readonly Wanted[],
		live: boolean,
	) => {
		const now = clock();
		const rows = new Map(existing.map((r) => [r.key, r]));
		for (const want of wanted) {
			const row = rows.get(want.key);
			rows.delete(want.key);
			if (!row)
				store.put(
					KIND,
					want.key,
					want.at,
					{ d: databaseId, e: want.entryId },
					live && want.at <= now && (want.chosen || want.dueAt <= now)
						? { claimedAt: now, result: "past" }
						: undefined,
				);
			// A row that is tried again keeps the time of its next try.
			else if (
				row.claimedAt === null &&
				!tries(row.result) &&
				row.at !== want.at
			)
				store.put(KIND, want.key, want.at, row.payload);
		}
		for (const row of rows.values())
			if (row.claimedAt === null) store.remove(KIND, row.key);
			else if (!live && row.at < now - KEPT_MS) store.drop(KIND, row.key);
	};

	const wantedAll = (
		databaseId: string,
		list: List,
		rows: readonly EntryRow[],
		time: string,
	): Wanted[] =>
		rows.flatMap((row) => wantedOf(databaseId, list, row, time) ?? []);

	const followNow = (
		databaseId: string,
		entryIds: readonly string[] | "all",
	) => {
		const list = listOf(databaseId);
		const time = dayTime();
		if (entryIds === "all") {
			const rows = list ? candidates(databaseId, list) : [];
			match(
				databaseId,
				store.under(KIND, `${databaseId}:`),
				list ? wantedAll(databaseId, list, rows, time) : [],
				true,
			);
			return;
		}
		for (const entryId of entryIds)
			match(
				databaseId,
				store.under(KIND, `${databaseId}:${entryId}:`),
				list
					? wantedAll(
							databaseId,
							list,
							candidates(databaseId, list, entryId),
							time,
						)
					: [],
				true,
			);
	};

	const databaseIds = (): string[] =>
		client
			.prepare("select note_id from note_database")
			.pluck()
			.all() as string[];

	const follow: Reminders["follow"] = (databaseId, entryIds) => {
		followNow(databaseId, entryIds);
		scheduler.poke();
	};

	/** Trash, restore and delete for good: of a database itself, or of a page above it. */
	const onNotes = (change: NotesChange) => {
		if (
			change.kind !== "trashed" &&
			change.kind !== "restored" &&
			change.kind !== "deleted"
		)
			return;
		const changed = new Set(change.ids);
		const known = new Set(databaseIds());
		for (const id of changed)
			if (change.kind === "deleted" || known.has(id))
				client.transaction(() => followNow(id, "all"))();
		scheduler.poke();
	};

	const turn = () => new Promise((resolve) => setImmediate(resolve));

	/** Everything once, a database and a slice at a time: each slice is read and matched in one go. */
	const compare = async () => {
		client
			.prepare(
				`delete from schedule_item where kind = ? and claimed_at is null
					and substr(key, 1, instr(key, ':') - 1) not in (select note_id from note_database)`,
			)
			.run(KIND);
		for (const id of databaseIds()) {
			for (const entry of client
				.prepare(
					"select id from note_entry where database_id = ? and deleted_at is null and not json_valid(data)",
				)
				.pluck()
				.all(id) as string[])
				damaged("values", entry);
			let after = "";
			let more = true;
			while (more) {
				await turn();
				if (stopped) return;
				client.transaction(() => {
					const list = listOf(id);
					const rows = list ? candidates(id, list, undefined, after) : [];
					more = rows.length === SLICE;
					const last = rows.at(-1)?.id ?? "";
					// ";" is the character after ":", so this is every row of the entries between the two ids.
					match(
						id,
						store.between(
							KIND,
							after ? `${id}:${after};` : `${id}:`,
							more ? `${id}:${last};` : `${id};`,
						),
						list ? wantedAll(id, list, rows, dayTime()) : [],
						false,
					);
					after = last;
				})();
			}
		}
	};

	/**
	 * Another time for dates without one moves their rows: their keys hold the day, so no entry is read for it. A piece at
	 * a time, so that fifty long lists do not hold up everything else.
	 */
	const retime = async () => {
		const times = new Map<string, { at: number; dueAt: number }>();
		let after = "";
		for (;;) {
			await turn();
			if (stopped) return;
			const time = dayTime();
			const rows = client.transaction(() => {
				const rows = client
					.prepare(
						`select key, at, result from schedule_item where kind = ?
							and (claimed_at is null or result = 'past')
							and key > ? and key glob '*:????-??-??:b*' order by key limit ${SLICE}`,
					)
					.all(KIND, after) as {
					key: string;
					at: number;
					result: string | null;
				}[];
				const now = clock();
				for (const row of rows) {
					if (tries(row.result)) continue;
					const [, , day = "", spec = ""] = row.key.split(":");
					let moved = times.get(`${time}${day}${spec}`);
					if (!moved) {
						const before = spec === "bday" ? "day" : Number(spec.slice(1));
						const date = { time: false as const, start: day };
						moved = {
							at: remindAt(
								date,
								{ before: before as 0 | 10 | 60 | "day" },
								time,
								timeZone,
							),
							dueAt: dueInstant(date, time, timeZone),
						};
						times.set(`${time}${day}${spec}`, moved);
					}
					const { at, dueAt } = moved;
					if (row.result === "past") {
						// A later time of day: what had passed is still to come.
						if (dueAt > now) store.again(KIND, row.key, at, null);
						continue;
					}
					if (at === row.at) continue;
					store.put(KIND, row.key, at, {});
					// An earlier one that is over already: nothing is sent, as the panel says. What was waiting from before
					// (no device, neod off) is still to be said.
					if (row.at > now && at <= now && dueAt <= now)
						if (store.claim(KIND, row.key, now))
							store.finish(KIND, row.key, "past");
				}
				return rows;
			})();
			const last = rows.at(-1);
			if (!last || rows.length < SLICE) return;
			after = last.key;
		}
	};
	let retiming: Promise<void> = Promise.resolve();

	const readMark = (): number => {
		if (!deps.markFile) return 0;
		try {
			const mark = Number(readFileSync(deps.markFile, "utf8"));
			if (!Number.isFinite(mark)) return 0;
			// A clock that was far ahead once: nothing was sent later than now, and the file says so from here on.
			if (mark <= clock()) return mark;
			const now = clock();
			writeMark(now);
			return now;
		} catch {
			return 0;
		}
	};
	const writeMark = (mark: number) => {
		if (!deps.markFile) return;
		try {
			writeFileSync(`${deps.markFile}.new`, String(mark), { mode: 0o600 });
			renameSync(`${deps.markFile}.new`, deps.markFile);
		} catch (error) {
			deps.onError?.("the mark of the reminders was not written", error);
		}
	};
	const storedMark = (): number => Number(setting(MARK_KEY) ?? 0) || 0;

	/** Claims rows and, with them, moves the mark. What somebody else has is left out. */
	const claim = <T extends { row: ScheduleRow }>(wanted: readonly T[]): T[] => {
		if (wanted.length === 0) return [];
		const { got, mark } = client.transaction(() => {
			const got = wanted.filter((c) => store.claim(KIND, c.row.key, clock()));
			const mark = got.reduce(
				(max, c) => Math.max(max, c.row.at),
				Math.min(storedMark(), clock()),
			);
			if (got.length) saveSetting(MARK_KEY, mark);
			return { got, mark };
		})();
		if (got.length) writeMark(mark);
		return got;
	};

	/** A row's entry as it is now, or null when the row is out of date. */
	const current = (row: ScheduleRow, time: string) => {
		const { d, e } = row.payload;
		if (!d || !e) return null;
		const list = listOf(d);
		const entry = list ? candidates(d, list, e)[0] : undefined;
		if (!list || !entry) return null;
		const want = wantedOf(d, list, entry, time);
		return want?.key === row.key ? { list, entry, want, d, e } : null;
	};

	/** Sends one message for these rows, and notes what came of it for each. */
	const deliver = async (
		claimed: readonly Claimed[],
		said: string,
		message: Omit<ReminderMessage, "kind">,
		/** The key of a message for several: what is tried again is tried as that one message. */
		group?: string,
	) => {
		let outcome: "sent" | "nothing tried" | "failed";
		try {
			const tally = await notify.send(
				{ kind: "notes.reminder", ...message },
				{ only: "push" },
			);
			outcome =
				tally.delivered > 0 ? "sent" : tally.idle ? "nothing tried" : "failed";
		} catch (error) {
			deps.onError?.("a reminder could not be sent", error);
			outcome = "failed";
		}
		client.transaction(() => note(claimed, said, outcome, group))();
	};

	const note = (
		claimed: readonly Claimed[],
		said: string,
		outcome: "sent" | "nothing tried" | "failed",
		group: string | undefined,
	) => {
		for (const { row } of claimed) {
			const payload = group ? { ...row.payload, g: group } : row.payload;
			// A row that only waits to be told of as unsure was never to be sent again.
			const unsure = row.result?.startsWith("unsure") === true;
			const n = tries(row.result);
			if (outcome === "sent")
				store.finish(KIND, row.key, unsure ? "told" : said);
			else if (unsure) {
				// Three tries, as the others.
				const told = Number(row.result?.split(":")[1] ?? 0);
				if (outcome === "failed")
					store.finish(
						KIND,
						row.key,
						told < RETRIES ? `unsure:${told + 1}` : "failed",
					);
			} else if (outcome === "nothing tried")
				store.again(KIND, row.key, row.at, row.result, payload);
			else if (n < RETRIES)
				store.again(
					KIND,
					row.key,
					clock() + RETRY_MS,
					`retry:${n + 1}`,
					payload,
				);
			else store.finish(KIND, row.key, "failed");
		}
	};

	const plural = (n: number, one: string, many: string) =>
		`${n} ${n === 1 ? one : many}`;

	type Several = "missed" | "more" | "unsure";
	const severalText: Record<Several, (n: number) => string> = {
		missed: (n) => `${plural(n, "to-do is", "to-dos are")} overdue`,
		more: (n) => `${plural(n, "more to-do is", "more to-dos are")} due`,
		unsure: (n) =>
			`${plural(n, "reminder", "reminders")} may not have reached you. Look at your to-dos.`,
	};
	/** A key of its own for each, so that one does not replace another on the phone. */
	const severalKey = (what: Several) =>
		`${NOTIFY_NOTES_KEY_PREFIX}${what}:${clock()}`;

	const summary = async (
		claimed: readonly Claimed[],
		what: Several,
		key = severalKey(what),
	) => {
		if (claimed.length === 0) return;
		await deliver(
			claimed,
			"grouped",
			{
				key,
				title: "To-dos",
				body: severalText[what](claimed.length),
				href: "/notes",
			},
			key,
		);
	};

	/** What was claimed before a stop and never finished may or may not have gone out: said once, not sent again. */
	let unsure = false;
	let lookAgain: NodeJS.Timeout | undefined;
	const later = (ms: number) => {
		clearTimeout(lookAgain);
		lookAgain = setTimeout(() => {
			void tellUnsure().catch((e) =>
				deps.onError?.("a reminder could not be told of", e),
			);
		}, ms);
		lookAgain.unref?.();
	};
	const findUnsure = () => {
		store.unsettled(KIND, "unsure", clock(), SENDING_MS);
		if (store.withResult(KIND, "unsure%").length) unsure = true;
	};
	const tellUnsure = async () => {
		if (stopped) return;
		findUnsure();
		// Claimed a moment ago: another server may still be sending it.
		if (store.unfinished(KIND)) later(SENDING_MS);
		if (!unsure || !notify.deviceCount() || !notify.eventOn("notes.reminder"))
			return;
		const rows = store.withResult(KIND, "unsure%");
		unsure = false;
		if (!rows.length) return;
		const time = dayTime();
		const open = rows.filter((row) => {
			if (current(row, time)) return true;
			store.finish(KIND, row.key, "dropped");
			return false;
		});
		await summary(
			open.map((row) => ({ row, title: "", body: "", href: "", tag: "" })),
			"unsure",
		);
		// What could not be told is told again after a while, also when nothing else is waiting.
		unsure = store.withResult(KIND, "unsure%").length > 0;
		if (unsure) later(RETRY_MS);
	};

	scheduler.register(KIND, async (due) => {
		if (!notify.eventOn("notes.reminder")) {
			// Switched off: not wanted, also not later.
			client.transaction(() => {
				for (const row of due)
					if (store.claim(KIND, row.key, clock()))
						store.finish(KIND, row.key, "off");
			})();
			return;
		}
		// With no device nothing counts as sent: the rows wait, and nothing looks at them until one is added.
		if (!notify.deviceCount()) return false;
		await tellUnsure();
		const now = clock();
		const time = dayTime();
		const missed: Claimed[] = [];
		const single: Claimed[] = [];
		/** Messages for several that are tried again, by their keys. */
		const again = new Map<string, Claimed[]>();
		for (const [i, row] of due.entries()) {
			if (i > 0 && i % SLICE === 0) await turn();
			const found = current(row, time);
			if (!found) {
				store.remove(KIND, row.key);
				continue;
			}
			const { list, entry, want, d, e } = found;
			// Its time was moved and the row not yet: fifty long lists take a while.
			if (!tries(row.result) && want.at > now) {
				store.put(KIND, row.key, want.at, row.payload);
				continue;
			}
			const item: Claimed = {
				row,
				title: entry.title,
				body: reminderText({
					due: want.date,
					value: want.value,
					now,
					list: list.title,
					dayTime: time,
					timeZone,
				}),
				href: `/notes/${d}?entry=${e}`,
				tag: `${NOTIFY_NOTES_KEY_PREFIX}${d}:${e}`,
			};
			const group = row.payload.g;
			if (group) {
				const items = again.get(group);
				if (items) items.push(item);
				else again.set(group, [item]);
			} else if (!tries(row.result) && now - row.at > MISSED_AFTER)
				missed.push(item);
			else single.push(item);
		}
		for (const [key, items] of again)
			await summary(
				claim(items),
				key.slice(NOTIFY_NOTES_KEY_PREFIX.length).split(":")[0] as Several,
				key,
			);
		// Claimed right before their message, so that a stop in the middle leaves the rest for after it.
		await summary(claim(missed), "missed");
		let room = Math.max(
			0,
			NOTIFY_NOTES_MAX_PER_HOUR - notify.notesSentSince(now - HOUR),
		);
		const more: Claimed[] = [];
		for (const item of single) {
			if (room <= 0) {
				more.push(item);
				continue;
			}
			if (!claim([item]).length) continue;
			room--;
			await deliver([item], "sent", {
				key: item.tag,
				title: item.title,
				body: item.body,
				href: item.href,
			});
		}
		await summary(claim(more), "more");
	});

	let stopped = false;
	let unfollow: (() => void) | undefined;
	let unheard: (() => void) | undefined;
	const status = (): NotesDbReminders => ({
		dayTime: dayTime(),
		devices: notify.deviceCount(),
		on: notify.eventOn("notes.reminder"),
		timeZone,
	});

	return {
		follow,
		status,
		setDayTime(time) {
			saveSetting(DAY_TIME_KEY, time);
			retiming = retiming
				.then(retime)
				.then(() => scheduler.poke())
				.catch((e) => deps.onError?.("the reminders were not moved", e));
			return status();
		},
		async start() {
			stopped = false;
			unfollow ??= deps.events?.subscribe(onNotes);
			unheard ??= notify.onDeviceAdded(() => {
				scheduler.poke();
				later(0);
			});
			await compare();
			if (stopped) return;
			const mark = readMark();
			client.transaction(() => {
				// The database is older than what was sent since: it was put back from a backup.
				if (mark > storedMark()) {
					store.settle(KIND, mark, clock(), "restored");
					saveSetting(MARK_KEY, mark);
				}
			})();
			findUnsure();
			scheduler.start();
			await tellUnsure();
		},
		stop() {
			stopped = true;
			clearTimeout(lookAgain);
			scheduler.stop();
			unfollow?.();
			unfollow = undefined;
			unheard?.();
			unheard = undefined;
		},
		run: () => retiming.then(tellUnsure).then(() => scheduler.run()),
	};
}
