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
	type HistoryUserNas,
	type HolderCertainty,
	NeoError,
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
 *
 * SQLite answers on the server's one thread, and 7 days of a full history are seconds of work. So a span is read a
 * slice at a time (`SLICE_MS`), and between two statements everything else gets its turn.
 */

const MINUTE_MS = 60_000;
const inSlice = "where minute >= ? and minute < ?";
/** A sum as a number the answer may hold: what a second box writes of itself can be any size. */
const sayable = (sum: number) => Math.min(sum, Number.MAX_SAFE_INTEGER);
/** Half an hour of the most rows the history takes is read in about 15 ms; a whole day of them took 650 ms. */
const SLICE_MS = 30 * MINUTE_MS;
// ponytail: when the distinct files of one program on one share reach this, the weakest half is forgotten, so "more" is then
// a floor. Without a bound a full history held 750,000 names, and collecting them stopped the server for a few hundred ms
// at a time.
const FILES_COUNTED_MAX = 1000;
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

/** Whose history is read: this server's, or a second box's. */
interface Source {
	db: Db;
	box: string | undefined;
}

/**
 * For a box, the tables a statement names stand for the box's rows of its own tables: the statements are the same for
 * both, and a box, which has no share counters, has no share minutes. The box is bound like every other value.
 */
const OF_BOX = `with process_recorded as (select minute, seconds, 0 as share_seconds, process_seconds, processes_partial, disk_bytes from process_box_recorded where box = ?),
share_minute as (select 0 as minute, '' as share, 0 as read_bytes, 0 as write_bytes, 0 as data_ops, 0 as list_ops, 0 as check_ops, 0 as neod_checks, '' as named, 0 as partial where 0),
process_minute as (select minute, app_kind, app, service, program, processes, command, read_bytes, write_bytes, net_rx_bytes, net_tx_bytes, cpu_ms, nas from process_box_minute where box = ?)
`;

const prepared = ({ db, box }: Source, sql: string) => ({
	statement: db.$client.prepare(box === undefined ? sql : OF_BOX + sql),
	first: box === undefined ? [] : [box, box],
});

const all = <T>(source: Source, sql: string, ...args: unknown[]): T[] => {
	const { statement, first } = prepared(source, sql);
	return statement.all(...first, ...args) as T[];
};

/** Lets the event loop run: terminals, live views and health checks are answered between two statements. */
const giveWay = () => new Promise<void>((resolve) => setImmediate(resolve));

export interface HistoryReadOptions {
	/** The second box whose history is read; without it, this server's. */
	box?: string | undefined;
	/** Ends the reading with CONFLICT at its next pause. */
	signal?: AbortSignal;
	/** For a test. */
	pause?: () => Promise<void>;
}

async function breathe({ signal, pause = giveWay }: HistoryReadOptions) {
	await pause();
	if (signal?.aborted)
		throw new NeoError(
			"CONFLICT",
			"A newer request for the history took the place of this one",
		);
}

/** `step` in minutes; the bars start at the minute of `from`, and the last may be shorter. */
export async function historyTimeline(
	db: Db,
	input: ProcessTimelineInput,
	now: number,
	options: HistoryReadOptions = {},
): Promise<ProcessTimeline> {
	const source: Source = { db, box: options.box };
	const { start, end, since } = minutesOf(input, now);
	const stepMs = input.step * MINUTE_MS;
	const bars: HistoryBar[] = [];
	for (let from = start; from < end; from += stepMs)
		bars.push({
			from,
			to: Math.min(end, from + stepMs),
			recordedMinutes: 0,
			recordedSeconds: 0,
			shareSeconds: 0,
			processSeconds: 0,
			partialMinutes: 0,
			diskBytes: 0,
			shares: [],
		});

	// whole bars, so that none is summed in two pieces
	const sliceMs = Math.max(1, Math.floor(SLICE_MS / stepMs)) * stepMs;
	const inBar = "cast((minute - ?) / ? as integer) as bar";
	// neod's own checks are named whatever the judgement: neod knows it sent them
	const requests = "data_ops + list_ops + check_ops";
	for (let slice = start; slice < end; slice += sliceMs) {
		const from = Math.max(slice, since);
		const to = Math.min(end, slice + sliceMs);
		if (from >= to) continue;
		for (const row of all<{
			bar: number;
			minutes: number;
			seconds: number;
			shareSeconds: number;
			processSeconds: number;
			partialMinutes: number;
			disk: number;
		}>(
			source,
			`select ${inBar}, count(*) as minutes, sum(seconds) as seconds, sum(share_seconds) as shareSeconds, sum(process_seconds) as processSeconds, sum(processes_partial) as partialMinutes, total(disk_bytes) as disk from process_recorded ${inSlice} group by bar`,
			start,
			stepMs,
			from,
			to,
		)) {
			const bar = bars[row.bar];
			if (!bar) continue;
			bar.recordedMinutes = row.minutes;
			bar.recordedSeconds = row.seconds;
			bar.shareSeconds = row.shareSeconds;
			bar.processSeconds = row.processSeconds;
			bar.partialMinutes = row.partialMinutes;
			bar.diskBytes = sayable(row.disk);
		}
		for (const row of all<{ bar: number } & HistoryBar["shares"][number]>(
			source,
			`select ${inBar}, share,
				sum(case when named <> 'nobody' then read_bytes + write_bytes else 0 end) as namedBytes,
				sum(case when named = 'nobody' and not partial then read_bytes + write_bytes else 0 end) as unnamedBytes,
				sum(case when named = 'nobody' and partial then read_bytes + write_bytes else 0 end) as unknownBytes,
				sum(case when named <> 'nobody' then ${requests} else neod_checks end) as namedRequests,
				sum(case when named = 'nobody' and not partial then ${requests} - neod_checks else 0 end) as unnamedRequests,
				sum(case when named = 'nobody' and partial then ${requests} - neod_checks else 0 end) as unknownRequests
			from share_minute ${inSlice} group by bar, share
			order by bar, namedBytes + unnamedBytes + unknownBytes desc, namedRequests + unnamedRequests + unknownRequests desc, share`,
			start,
			stepMs,
			from,
			to,
		)) {
			const { bar, ...share } = row;
			const shares = bars[bar]?.shares;
			if (shares && shares.length < HISTORY_SHARES_MAX) shares.push(share);
		}
		await breathe(options);
	}

	const first = all<{ first: number | null }>(
		source,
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
	/** Minutes in which it had that certainty. */
	certainMinutes: number;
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

type ShareSum = Omit<HistoryShare, "likely" | "openPrograms">;

interface UserSum {
	who: Who;
	processes: number;
	readBytes: number;
	writeBytes: number;
	netBytes: number;
	minutes: number;
	command: string | null;
	/** The bytes of the minute the command is of. */
	most: number;
}

/** What the slices add up to. */
interface Sums {
	recordedMinutes: number;
	recordedSeconds: number;
	shareSeconds: number;
	processSeconds: number;
	partialMinutes: number;
	shares: Map<string, ShareSum>;
	users: Map<string, UserSum>;
	/** Those with files on a share. */
	programs: Map<string, Program>;
}

const byProgram = "group by app_kind, app, service, program";

/** One statement each, over the minutes of one slice; slices come oldest first. */
const STEPS: ((
	source: Source,
	from: number,
	to: number,
	sums: Sums,
) => void)[] = [
	function addRecorded(source, from, to, sums) {
		const [row] = all<{
			minutes: number;
			seconds: number;
			shareSeconds: number;
			processSeconds: number;
			partialMinutes: number;
		}>(
			source,
			`select count(*) as minutes, total(seconds) as seconds, total(share_seconds) as shareSeconds, total(process_seconds) as processSeconds, total(processes_partial) as partialMinutes from process_recorded ${inSlice}`,
			from,
			to,
		);
		sums.recordedMinutes += row?.minutes ?? 0;
		sums.recordedSeconds += row?.seconds ?? 0;
		sums.shareSeconds += row?.shareSeconds ?? 0;
		sums.processSeconds += row?.processSeconds ?? 0;
		sums.partialMinutes += row?.partialMinutes ?? 0;
	},
	function addShares(source, from, to, sums) {
		for (const row of all<ShareSum>(
			source,
			`select share,
				sum(read_bytes) as readBytes,
				sum(write_bytes) as writeBytes,
				sum(data_ops + list_ops + check_ops) as requests,
				sum(neod_checks) as neodChecks,
				sum(case when named = 'nobody' and not partial then read_bytes + write_bytes else 0 end) as unnamedBytes,
				sum(case when named = 'nobody' and partial then read_bytes + write_bytes else 0 end) as unknownBytes,
				sum(case when named = 'nobody' and partial then data_ops + list_ops + check_ops - neod_checks else 0 end) as unknownRequests
			from share_minute ${inSlice} group by share`,
			from,
			to,
		)) {
			const sum = sums.shares.get(row.share);
			if (!sum) {
				sums.shares.set(row.share, row);
				continue;
			}
			sum.readBytes += row.readBytes;
			sum.writeBytes += row.writeBytes;
			sum.requests += row.requests;
			sum.neodChecks += row.neodChecks;
			sum.unnamedBytes += row.unnamedBytes;
			sum.unknownBytes += row.unknownBytes;
			sum.unknownRequests += row.unknownRequests;
		}
	},
	function addUsers(source, from, to, sums) {
		for (const row of all<Who & Omit<UserSum, "who" | "command" | "most">>(
			source,
			// total(), which a second box's numbers cannot make fail as they can sum()
			`select app_kind, app, service, program,
				max(processes) as processes,
				total(read_bytes) as readBytes,
				total(write_bytes) as writeBytes,
				total(net_rx_bytes + net_tx_bytes) as netBytes,
				count(*) as minutes
			from process_minute ${inSlice} ${byProgram}`,
			from,
			to,
		)) {
			const key = keyOf(row);
			const sum = sums.users.get(key);
			if (!sum) {
				sums.users.set(key, { ...row, who: row, command: null, most: -1 });
				continue;
			}
			sum.processes = Math.max(sum.processes, row.processes);
			sum.readBytes += row.readBytes;
			sum.writeBytes += row.writeBytes;
			sum.netBytes += row.netBytes;
			sum.minutes += row.minutes;
		}
	},
	function addCommands(source, from, to, sums) {
		// SQLite takes `command` from the row that has the max()
		for (const row of all<Who & { command: string; most: number }>(
			source,
			`select app_kind, app, service, program, command, max(read_bytes + write_bytes) as most
			from process_minute ${inSlice} and command is not null ${byProgram}`,
			from,
			to,
		)) {
			const sum = sums.users.get(keyOf(row));
			if (!sum || row.most <= sum.most) continue;
			sum.command = row.command;
			sum.most = row.most;
		}
	},
	function addHolders(source, from, to, { programs }) {
		const bytesOf = new Map(
			all<{ minute: number; share: string; bytes: number }>(
				source,
				`select minute, share, read_bytes + write_bytes as bytes from share_minute ${inSlice}`,
				from,
				to,
			).map((r) => [`${r.minute} ${r.share}`, r.bytes]),
		);
		const { statement, first } = prepared(
			source,
			`select minute, app_kind, app, service, program, read_bytes + write_bytes as bytes, nas from process_minute ${inSlice} and nas is not null order by minute`,
		);
		const rows = statement.iterate(...first, from, to) as IterableIterator<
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
						certainMinutes: 0,
						minutesOpen: 0,
						likelyShareBytes: 0,
						likelyOwnBytes: 0,
						files: new Map(),
						seen: 0,
					};
					program.nas.set(entry.share, held);
				}
				held.minutesOpen += 1;
				if (RANK[entry.certainty] > RANK[held.certainty]) {
					held.certainty = entry.certainty;
					held.certainMinutes = 0;
				}
				if (entry.certainty === held.certainty) held.certainMinutes += 1;
				if (entry.certainty === "likely") {
					held.likelyShareBytes +=
						bytesOf.get(`${row.minute} ${entry.share}`) ?? 0;
					held.likelyOwnBytes += row.bytes;
				}
				held.seen = Math.max(held.seen, entry.files.length + entry.more);
				entry.files.forEach((file, place) => {
					const id = `${file.place} ${file.path}`;
					const known = held.files.get(id);
					if (known) {
						known.best = Math.min(known.best, place);
						known.count += 1;
						return;
					}
					held.files.set(id, { file, best: place, count: 1 });
					if (held.files.size >= FILES_COUNTED_MAX) forgetWeakest(held);
				});
			}
		}
	},
];

/** The files to name, in the order of a sort that is not run: a week can hold tens of thousands for one program. */
function foremost<F extends { best: number; count: number }>(
	files: Iterable<F>,
): F[] {
	const top: F[] = [];
	for (const f of files) {
		let at = top.length;
		while (at > 0) {
			const other = top[at - 1] as F;
			if ((f.best - other.best || other.count - f.count) >= 0) break;
			at -= 1;
		}
		if (at >= PROC_USE_FILES_MAX) continue;
		top.splice(at, 0, f);
		if (top.length > PROC_USE_FILES_MAX) top.pop();
	}
	return top;
}

/**
 * Keeps the better half of a program's files on a share: those that would be named now, then by best place and how often
 * seen, the newest first among equals, so that a file that shows up late has until the next cut to come back.
 */
function forgetWeakest(held: Held) {
	held.seen = Math.max(held.seen, held.files.size);
	const keep = new Set(foremost(held.files.values()));
	for (const f of [...held.files.values()]
		.reverse()
		.sort((a, b) => a.best - b.best || b.count - a.count)) {
		if (keep.size >= FILES_COUNTED_MAX / 2) break;
		keep.add(f);
	}
	for (const [id, f] of held.files) if (!keep.has(f)) held.files.delete(id);
}

/** Shares by certainty; of each the files that stood first in a minute, then those seen most often. */
function nasOf(program: Program | undefined): HistoryUserNas[] {
	return [...(program?.nas ?? [])]
		.sort(
			([a, x], [b, y]) =>
				RANK[y.certainty] - RANK[x.certainty] || a.localeCompare(b),
		)
		.slice(0, PROCESS_HISTORY_SHARES_MAX)
		.map(([share, held]) => {
			const files = foremost(held.files.values()).map((f) => f.file);
			return {
				share,
				certainty: held.certainty,
				minutes: held.certainMinutes,
				files,
				more: Math.max(held.files.size, held.seen) - files.length,
			};
		});
}

/** The busiest shares first, each with who is to be named for it and who had files open. */
function sharesOf({ shares, programs }: Sums): HistoryShare[] {
	const rows = [...shares.values()]
		.sort(
			(a, b) =>
				b.readBytes + b.writeBytes - (a.readBytes + a.writeBytes) ||
				b.requests - a.requests ||
				a.share.localeCompare(b.share),
		)
		.slice(0, HISTORY_SHARES_MAX);
	return rows.map((row) => {
		const here = [...programs.values()].flatMap((program) => {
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
function usersOf({ users, programs }: Sums): HistoryUser[] {
	const bytes = (u: UserSum) => u.readBytes + u.writeBytes + u.netBytes;
	return [...users]
		.sort(
			([a, x], [b, y]) =>
				Number(programs.has(b)) - Number(programs.has(a)) ||
				bytes(y) - bytes(x) ||
				a.localeCompare(b),
		)
		.slice(0, HISTORY_USERS_MAX)
		.map(([key, sum]) => ({
			app: appOf(sum.who),
			program: sum.who.program,
			processes: sum.processes,
			command: sum.command,
			readBytes: sayable(sum.readBytes),
			writeBytes: sayable(sum.writeBytes),
			netBytes: sayable(sum.netBytes),
			minutes: sum.minutes,
			nas: nasOf(programs.get(key)),
		}));
}

export async function historyTop(
	db: Db,
	range: ProcessHistoryRange,
	now: number,
	options: HistoryReadOptions = {},
): Promise<ProcessHistoryTop> {
	const source: Source = { db, box: options.box };
	const { end, since } = minutesOf(range, now);
	const newest = all<{ newest: number | null }>(
		source,
		"select max(minute) as newest from process_recorded where minute < ?",
		end,
	)[0]?.newest;
	// what is recorded while this reads stays out, so no part of the answer is a minute ahead of another
	const until = newest == null ? since : newest + MINUTE_MS;
	const sums: Sums = {
		recordedMinutes: 0,
		recordedSeconds: 0,
		shareSeconds: 0,
		processSeconds: 0,
		partialMinutes: 0,
		shares: new Map(),
		users: new Map(),
		programs: new Map(),
	};
	for (let from = since; from < until; from += SLICE_MS)
		for (const step of STEPS) {
			step(source, from, Math.min(until, from + SLICE_MS), sums);
			await breathe(options);
		}
	return {
		recordedMinutes: sums.recordedMinutes,
		recordedSeconds: sums.recordedSeconds,
		shareSeconds: sums.shareSeconds,
		processSeconds: sums.processSeconds,
		partialMinutes: sums.partialMinutes,
		shares: sharesOf(sums),
		users: usersOf(sums),
	};
}

/** One piece of long work at a time for a key: a newer one ends the one that runs. */
export class LatestOnly {
	readonly #running = new Map<string, AbortController>();

	get size(): number {
		return this.#running.size;
	}

	/** `work` must end when its signal says so; the caller's own `signal` ends it too. */
	async run<T>(
		key: string,
		signal: AbortSignal | undefined,
		work: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		this.#running.get(key)?.abort();
		const mine = new AbortController();
		this.#running.set(key, mine);
		try {
			return await work(
				signal ? AbortSignal.any([signal, mine.signal]) : mine.signal,
			);
		} finally {
			if (this.#running.get(key) === mine) this.#running.delete(key);
		}
	}
}
