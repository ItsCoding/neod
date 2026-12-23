import {
	HISTORY_OPEN_PROGRAMS_MAX,
	HISTORY_SHARES_MAX,
	HISTORY_USERS_MAX,
	type HistoryApp,
	type HistoryBar,
	type HistoryFile,
	type HistoryNas,
	type HistoryShare,
	type HistoryUser,
	type HolderCertainty,
	PROC_USE_FILES_MAX,
	PROCESS_HISTORY_KEEP_MS,
	PROCESS_HISTORY_SHARES_MAX,
	type ProcessHistoryRange,
	type ProcessHistoryTop,
	type ProcessTimeline,
	type ProcessTimelineInput,
} from "@neo/shared";
import type { Db } from "../../db/open.js";

/**
 * What the History part asks: bars over time, and who used the most in a span. Sums are made by SQLite; only the rows
 * with files on a share are read one by one. Nothing older than the 7 days is shown, pruned yet or not.
 */

const MINUTE_MS = 60_000;
/** A program is named for a span only when its likely minutes hold this part of the share's bytes (design 5.4). */
const REAL_PART_OF_SPAN = 1 / 4;

const RANK: Record<HolderCertainty, number> = {
	likely: 2,
	possible: 1,
	open: 0,
};

/** The minutes of a range that are kept: from the minute `from` lies in to the one `to` ends. */
function minutesOf({ from, to }: { from: number; to: number }, now: number) {
	const start = Math.floor(from / MINUTE_MS) * MINUTE_MS;
	const end = Math.ceil(to / MINUTE_MS) * MINUTE_MS;
	return { start, end, since: Math.max(start, now - PROCESS_HISTORY_KEEP_MS) };
}

const all = <T>(db: Db, sql: string, ...args: unknown[]): T[] =>
	db.$client.prepare(sql).all(...args) as T[];

/** `step` in minutes; the bars start at the minute of `from`, and the last may be shorter. */
export function historyTimeline(
	db: Db,
	input: ProcessTimelineInput,
	now: number,
): ProcessTimeline {
	const { start, end, since } = minutesOf(input, now);
	const stepMs = input.step * MINUTE_MS;
	const bars: HistoryBar[] = [];
	for (let from = start; from < end; from += stepMs)
		bars.push({
			from,
			to: Math.min(end, from + stepMs),
			recordedMinutes: 0,
			recordedSeconds: 0,
			diskBytes: 0,
			shares: [],
		});

	const inBar = "cast((minute - ?) / ? as integer) as bar";
	const inRange = "where minute >= ? and minute < ?";
	for (const row of all<{
		bar: number;
		minutes: number;
		seconds: number;
		disk: number;
	}>(
		db,
		`select ${inBar}, count(*) as minutes, sum(seconds) as seconds, sum(disk_bytes) as disk from process_recorded ${inRange} group by bar`,
		start,
		stepMs,
		since,
		end,
	)) {
		const bar = bars[row.bar];
		if (!bar) continue;
		bar.recordedMinutes = row.minutes;
		bar.recordedSeconds = row.seconds;
		bar.diskBytes = row.disk;
	}

	// neod's own checks are named whatever the judgement: neod knows it sent them
	const requests = "data_ops + list_ops + check_ops";
	for (const row of all<{ bar: number } & HistoryBar["shares"][number]>(
		db,
		`select ${inBar}, share,
			sum(case when named <> 'nobody' then read_bytes + write_bytes else 0 end) as namedBytes,
			sum(case when named = 'nobody' then read_bytes + write_bytes else 0 end) as unnamedBytes,
			sum(case when named <> 'nobody' then ${requests} else neod_checks end) as namedRequests,
			sum(case when named = 'nobody' then ${requests} - neod_checks else 0 end) as unnamedRequests
		from share_minute ${inRange} group by bar, share
		order by bar, namedBytes + unnamedBytes desc, namedRequests + unnamedRequests desc, share`,
		start,
		stepMs,
		since,
		end,
	)) {
		const { bar, ...share } = row;
		const shares = bars[bar]?.shares;
		if (shares && shares.length < HISTORY_SHARES_MAX) shares.push(share);
	}

	const first = all<{ first: number | null }>(
		db,
		"select min(minute) as first from process_recorded where minute >= ?",
		now - PROCESS_HISTORY_KEEP_MS,
	)[0]?.first;
	return { start: first ?? null, bars };
}

/** The columns a program is told apart by. */
interface Who {
	app_kind: HistoryApp["kind"];
	app: string;
	service: string | null;
	program: string;
}

const keyOf = (r: Who) =>
	JSON.stringify([r.app_kind, r.app, r.service, r.program]);
const appOf = (r: Who): HistoryApp => ({
	kind: r.app_kind,
	name: r.app,
	service: r.service,
});

/** What a program held on one share over the span. */
interface Held {
	certainty: HolderCertainty;
	minutesOpen: number;
	/** Bytes of the share in the minutes this program was likely, and its own bytes in them. */
	likelyShareBytes: number;
	likelyOwnBytes: number;
	/** By place and path: the best place it had in a minute's list, and in how many it was. */
	files: Map<string, { file: HistoryFile; best: number; count: number }>;
	/** The most files one minute saw, listed or not. */
	seen: number;
}

interface Program {
	who: Who;
	nas: Map<string, Held>;
}

/** Every program that had files on a share in the span, with what it held there. */
function holdersOf(db: Db, since: number, end: number): Map<string, Program> {
	const bytesOf = new Map(
		all<{ minute: number; share: string; bytes: number }>(
			db,
			"select minute, share, read_bytes + write_bytes as bytes from share_minute where minute >= ? and minute < ?",
			since,
			end,
		).map((r) => [`${r.minute} ${r.share}`, r.bytes]),
	);
	const programs = new Map<string, Program>();
	const rows = db.$client
		.prepare(
			"select minute, app_kind, app, service, program, read_bytes + write_bytes as bytes, nas from process_minute where minute >= ? and minute < ? and nas is not null order by minute",
		)
		.iterate(since, end) as IterableIterator<
		Who & { minute: number; bytes: number; nas: string }
	>;
	for (const row of rows) {
		const key = keyOf(row);
		let program = programs.get(key);
		if (!program) {
			program = { who: row, nas: new Map() };
			programs.set(key, program);
		}
		for (const entry of JSON.parse(row.nas) as HistoryNas[]) {
			let held = program.nas.get(entry.share);
			if (!held) {
				held = {
					certainty: entry.certainty,
					minutesOpen: 0,
					likelyShareBytes: 0,
					likelyOwnBytes: 0,
					files: new Map(),
					seen: 0,
				};
				program.nas.set(entry.share, held);
			}
			held.minutesOpen += 1;
			if (RANK[entry.certainty] > RANK[held.certainty])
				held.certainty = entry.certainty;
			if (entry.certainty === "likely") {
				held.likelyShareBytes +=
					bytesOf.get(`${row.minute} ${entry.share}`) ?? 0;
				held.likelyOwnBytes += row.bytes;
			}
			held.seen = Math.max(held.seen, entry.files.length + entry.more);
			entry.files.forEach((file, place) => {
				const id = `${file.place} ${file.path}`;
				const known = held.files.get(id);
				if (!known) held.files.set(id, { file, best: place, count: 1 });
				else {
					known.best = Math.min(known.best, place);
					known.count += 1;
				}
			});
		}
	}
	return programs;
}

/** Shares by certainty; of each the files that stood first in a minute, then those seen most often. */
function nasOf(program: Program | undefined): HistoryNas[] {
	return [...(program?.nas ?? [])]
		.sort(
			([a, x], [b, y]) =>
				RANK[y.certainty] - RANK[x.certainty] || a.localeCompare(b),
		)
		.slice(0, PROCESS_HISTORY_SHARES_MAX)
		.map(([share, held]) => {
			const files = [...held.files.values()]
				.sort((a, b) => a.best - b.best || b.count - a.count)
				.slice(0, PROC_USE_FILES_MAX)
				.map((f) => f.file);
			return {
				share,
				certainty: held.certainty,
				files,
				more: Math.max(held.files.size, held.seen) - files.length,
			};
		});
}

function sharesOf(
	db: Db,
	since: number,
	end: number,
	holders: ReadonlyMap<string, Program>,
): HistoryShare[] {
	const rows = all<Omit<HistoryShare, "likely" | "openPrograms">>(
		db,
		`select share,
			sum(read_bytes) as readBytes,
			sum(write_bytes) as writeBytes,
			sum(data_ops + list_ops + check_ops) as requests,
			sum(neod_checks) as neodChecks,
			sum(case when named = 'nobody' then read_bytes + write_bytes else 0 end) as unnamedBytes
		from share_minute where minute >= ? and minute < ? group by share
		order by readBytes + writeBytes desc, requests desc, share limit ?`,
		since,
		end,
		HISTORY_SHARES_MAX,
	);
	return rows.map((row) => {
		const here = [...holders.values()].flatMap((program) => {
			const held = program.nas.get(row.share);
			return held ? [{ who: program.who, held }] : [];
		});
		const [most] = here
			.filter(({ held }) => held.likelyShareBytes > 0)
			.sort(
				(a, b) =>
					b.held.likelyShareBytes - a.held.likelyShareBytes ||
					b.held.likelyOwnBytes - a.held.likelyOwnBytes ||
					a.who.program.localeCompare(b.who.program),
			);
		const enough =
			most &&
			most.held.likelyShareBytes >=
				(row.readBytes + row.writeBytes) * REAL_PART_OF_SPAN;
		const names = here
			.sort(
				(a, b) =>
					b.held.minutesOpen - a.held.minutesOpen ||
					a.who.program.localeCompare(b.who.program),
			)
			.map(({ who }) => who.program);
		return {
			...row,
			likely: enough
				? {
						program: most.who.program,
						app: appOf(most.who),
						minutesOpen: most.held.minutesOpen,
					}
				: null,
			openPrograms: [...new Set(names)].slice(0, HISTORY_OPEN_PROGRAMS_MAX),
		};
	});
}

/** Programs with files on a share first, then by disk and network bytes; the cut keeps that order. */
function usersOf(
	db: Db,
	since: number,
	end: number,
	holders: ReadonlyMap<string, Program>,
): HistoryUser[] {
	const where = "from process_minute where minute >= ? and minute < ?";
	const group = "group by app_kind, app, service, program";
	const commands = new Map(
		// SQLite takes `command` from the row that has the max()
		all<Who & { command: string }>(
			db,
			`select app_kind, app, service, program, command, max(read_bytes + write_bytes) as most ${where} and command is not null ${group}`,
			since,
			end,
		).map((r) => [keyOf(r), r.command]),
	);
	return all<
		Who & {
			processes: number;
			readBytes: number;
			writeBytes: number;
			netBytes: number;
			minutes: number;
		}
	>(
		db,
		`select app_kind, app, service, program,
			max(processes) as processes,
			sum(read_bytes) as readBytes,
			sum(write_bytes) as writeBytes,
			sum(net_rx_bytes + net_tx_bytes) as netBytes,
			count(*) as minutes
		${where} ${group}`,
		since,
		end,
	)
		.map((row) => ({ row, key: keyOf(row) }))
		.sort(
			(a, b) =>
				Number(holders.has(b.key)) - Number(holders.has(a.key)) ||
				b.row.readBytes +
					b.row.writeBytes +
					b.row.netBytes -
					(a.row.readBytes + a.row.writeBytes + a.row.netBytes) ||
				a.key.localeCompare(b.key),
		)
		.slice(0, HISTORY_USERS_MAX)
		.map(({ row, key }) => ({
			app: appOf(row),
			program: row.program,
			processes: row.processes,
			command: commands.get(key) ?? null,
			readBytes: row.readBytes,
			writeBytes: row.writeBytes,
			netBytes: row.netBytes,
			minutes: row.minutes,
			nas: nasOf(holders.get(key)),
		}));
}

export function historyTop(
	db: Db,
	range: ProcessHistoryRange,
	now: number,
): ProcessHistoryTop {
	const { end, since } = minutesOf(range, now);
	const [recorded] = all<{ minutes: number; seconds: number }>(
		db,
		"select count(*) as minutes, total(seconds) as seconds from process_recorded where minute >= ? and minute < ?",
		since,
		end,
	);
	const holders = holdersOf(db, since, end);
	return {
		recordedMinutes: recorded?.minutes ?? 0,
		recordedSeconds: recorded?.seconds ?? 0,
		shares: sharesOf(db, since, end, holders),
		users: usersOf(db, since, end, holders),
	};
}
