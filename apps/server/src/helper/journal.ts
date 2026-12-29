import { readFile } from "node:fs/promises";
import { setImmediate as breathe } from "node:timers/promises";
import {
	JOURNAL_ANSWER_BYTES,
	JOURNAL_BOOTS_MAX,
	JOURNAL_MESSAGE_CHARS,
	JOURNAL_SOURCES,
	type JournalBoots,
	JournalCursor,
	type JournalEntry,
	type JournalPage,
	type JournalReadArgs,
	journalSourcesOf,
	journalWindowProblem,
	NeoError,
	type OpsRole,
} from "@neo/shared";
import {
	type OwnConnection,
	type OwnFields,
	ownConnection,
	ownEntries,
} from "./journal-own.js";
import {
	type JournalLine,
	type JournalRun,
	type RunJournal,
	runJournal,
} from "./journal-run.js";
import { FIXED, LIMITS } from "./limits.js";
import {
	hideSecrets,
	KeysAcrossEntries,
	looksLikeKeyRest,
	plainText,
} from "./log-redact.js";
import type { Handlers, OpsModule } from "./ops.js";
import { roleOf } from "./role.js";

// `journal.read` and `journal.boots`: the system's log, a page at a time. The arguments of journalctl are fixed; of the caller's
// there are numbers and a cursor in journald's own shape. The text of a search is not among them: journalctl would find it in what is
// hidden here, and whatever then differs in the answer (a place, "more", the time it took) tells a secret to whoever guesses it letter
// by letter. So the log is read in portions, its secrets are taken out, and only then is the text looked for.
// Everything an entry holds was written by some program, so it is read as data of any shape: bytes, lists, nothing at all.

export interface JournalDeps {
	run?: RunJournal;
	journalctl?: string;
	/** `/etc/neo/neo.env`; tests name another file. */
	envFile?: string;
	/** The control key of a box, bound to the address of the panel. */
	agentKeys?: string;
	passwd?: string;
	/** Epoch ms. */
	now?: () => number;
	/** How long the entries of one answer may be worked on. */
	workMs?: number;
	/** How long one answer may go on reading. */
	readMs?: number;
}

const COMMON_FIELDS =
	"PRIORITY,SYSLOG_IDENTIFIER,MESSAGE,_COMM,_PID,_UID,_SYSTEMD_UNIT,USER_ID";
const TOO_LONG = "[too long to show]";
const SPLITS =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	/[\u0000-\u0008\u000e-\u001a\u001c-\u001f\u007f-\u0084\u0086-\u009a\u009c-\u009f]/g;
const LINE_BREAK = " \u21b5 ";
/**
 * So many entries before the ones that are shown are read too: a private key can be spread over several entries, and only the ones
 * before it tell that a short line is its last one. From a beginning on, that long before it.
 */
const CONTEXT = 60;
const CONTEXT_S = 600;
/** More than journalctl prints of one value; only a field that was sent many times in one entry gets there. */
const MESSAGE_READ_CHARS = 8192;

/** One reading of the log: this many entries, back in time or on, from a place in it or from its end. */
export interface JournalStep {
	back: boolean;
	lines: number;
	cursor?: string;
}

/** The arguments of one reading. `boot` is already looked up: 0, or the id of a start. */
export function journalArgs(
	args: JournalReadArgs,
	boot: string | null,
	step: JournalStep,
): string[] {
	const source = JOURNAL_SOURCES[args.source];
	return [
		"--no-pager",
		"--quiet",
		"--output=json",
		`--output-fields=${COMMON_FIELDS}`,
		"--utc",
		// 7 is everything: with a level, entries that name none are left out
		...(args.priority === 7 ? [] : [`--priority=${args.priority}`]),
		...(source.units ?? []).map((unit) => `--unit=${unit}`),
		...(boot === null ? [] : [`--boot=${boot}`]),
		// journalctl takes a beginning or a cursor, not both; and a little before the beginning is read too, see `CONTEXT`. So the
		// beginning that was asked for is looked at here.
		...(args.since === undefined || step.cursor
			? []
			: [`--since=@${Math.max(0, args.since - CONTEXT_S)}`]),
		...(args.until === undefined ? [] : [`--until=@${args.until}`]),
		...(step.back
			? // the entry of the cursor comes first, and is dropped
				[
					"--reverse",
					`--lines=${step.lines + (step.cursor ? 1 : 0)}`,
					...(step.cursor ? [`--cursor=${step.cursor}`] : []),
				]
			: // `+`: the oldest ones after it, not the newest ones
				[`--lines=+${step.lines}`, `--after-cursor=${step.cursor}`]),
		...(source.match ? [source.match] : []),
	];
}

type Fields = Record<string, unknown>;

/** A value of the log as text: a string, bytes, a field sent more than once, or null where journalctl found it too long. */
function textOf(value: unknown): string {
	if (value === undefined) return "";
	if (typeof value === "string")
		return value.length > MESSAGE_READ_CHARS ? TOO_LONG : value;
	if (value === null || !Array.isArray(value)) return TOO_LONG;
	if (value.length > 0 && value.every((v) => typeof v === "number")) {
		const bytes = Uint8Array.from(value as number[]);
		try {
			return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			return `[binary, ${bytes.length} bytes]`;
		}
	}
	let out = "";
	for (const part of value) {
		// a list in a list is bytes: one more level, never more
		const text =
			Array.isArray(part) && part.some((v) => typeof v !== "number")
				? TOO_LONG
				: textOf(part);
		out += out === "" ? text : `\n${text}`;
		if (out.length > MESSAGE_READ_CHARS) return TOO_LONG;
	}
	return out;
}

/** A field journald sets itself. */
const trusted = (value: unknown): string | null =>
	typeof value === "string" ? value : null;

interface Row extends OwnFields {
	cursor: string;
	at: number;
	boot: string;
	priority: number | null;
	identifier: string | null;
	/** The message without what a page would obey and without keys; the other secrets are still in it. */
	plain: string;
}

/** Who wrote it: a key is followed over the entries of one program. */
const streamOf = (row: Row): string =>
	`${row.unit}|${row.pid}|${row.identifier}`;

/**
 * The message as plain text. A control character becomes a space, which can stand in the middle of a word (`pass\0word=…`): where the
 * text without them holds more secrets, it is that one.
 */
function plainMessage(text: string): string {
	const plain = plainText(text);
	const joined = plainText(text.replace(SPLITS, ""));
	return joined !== plain &&
		hideSecrets(joined).hidden > hideSecrets(plain).hidden
		? joined
		: plain;
}

function rowOf(line: JournalLine): Row | null {
	const cursor = JournalCursor.safeParse(line.cursor);
	if (!cursor.success) return null;
	const place = new Map(
		cursor.data.split(";").map((part) => [part[0], part.slice(2)]),
	);
	const empty = {
		cursor: cursor.data,
		at: Math.floor(Number.parseInt(place.get("t") ?? "0", 16) / 1000),
		boot: place.get("b") ?? "",
		priority: null,
		identifier: null,
		message: null,
		comm: null,
		uid: null,
		pid: null,
		unit: null,
		userId: null,
		plain: TOO_LONG,
	};
	if (line.text === null) return empty;
	let fields: Fields;
	try {
		fields = JSON.parse(line.text) as Fields;
	} catch {
		return { ...empty, plain: "[not readable]" };
	}
	const level = trusted(fields.PRIORITY);
	return {
		...empty,
		priority: level && /^[0-7]$/.test(level) ? Number(level) : null,
		identifier:
			textOf(fields.SYSLOG_IDENTIFIER) || trusted(fields._COMM) || null,
		message: trusted(fields.MESSAGE),
		comm: trusted(fields._COMM),
		uid: trusted(fields._UID),
		pid: trusted(fields._PID),
		unit: trusted(fields._SYSTEMD_UNIT),
		userId: trusted(fields.USER_ID),
		plain: plainMessage(textOf(fields.MESSAGE)),
	};
}

/** Cut to `max`, not in the middle of a character. */
function cutTo(text: string, max: number): string {
	if (text.length <= max) return text;
	const end = /[\ud800-\udbff]/.test(text[max - 1] ?? "") ? max - 1 : max;
	return text.slice(0, end);
}

const oneLine = (text: string): string =>
	text.replace(/^\n+|\n+$/g, "").replace(/\n+/g, LINE_BREAK);

/** A short field as shown: its secrets hidden too, a program names itself as it likes. */
const label = (text: string | null, max: number): string | null =>
	text === null
		? null
		: cutTo(oneLine(hideSecrets(plainText(text)).text), max) || null;

function entryOf(row: Row): { entry: JournalEntry; whole: string } {
	const { text, hidden } = hideSecrets(row.plain);
	const whole = oneLine(text);
	const message = cutTo(whole, JOURNAL_MESSAGE_CHARS);
	const pid = Number(row.pid);
	return {
		whole,
		entry: {
			cursor: row.cursor,
			at: row.at,
			priority: row.priority,
			unit: label(row.unit, 256),
			identifier: label(row.identifier, 100),
			pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
			boot: row.boot,
			message,
			hidden,
			cut: whole.length - message.length,
		},
	};
}

/** At most two readings at once and five a second: each one is a program that reads a large log. */
function createTurns(now: () => number) {
	let active = 0;
	let begun: number[] = [];
	return async <T>(work: () => Promise<T>): Promise<T> => {
		const at = now();
		begun = begun.filter((t) => at - t < 1000 && t <= at);
		if (
			active >= LIMITS.journalAtOnce ||
			begun.length >= LIMITS.journalPerSecond
		)
			throw new NeoError("UNAVAILABLE", "Too many log reads at once");
		begun.push(at);
		active += 1;
		try {
			return await work();
		} finally {
			active -= 1;
		}
	};
}

export function createJournalModule(
	deps: JournalDeps = {},
): OpsModule & { ops: Pick<Handlers, "journal.read" | "journal.boots"> } {
	const run = deps.run ?? runJournal;
	const file = deps.journalctl ?? FIXED.journalctl;
	const now = deps.now ?? Date.now;
	const workMs = deps.workMs ?? LIMITS.journalWorkMs;
	const readMs = deps.readMs ?? LIMITS.journalReadMs;
	const turn = createTurns(now);

	const journalctl = async (
		args: string[],
		timeoutMs: number,
		signal?: AbortSignal,
		maxLineBytes = LIMITS.journalLineBytes,
	): Promise<JournalRun> => {
		const out = await run({
			file,
			args,
			timeoutMs,
			maxLineBytes,
			maxKeptBytes: LIMITS.journalKeptBytes,
			maxReadBytes: LIMITS.journalReadBytes,
			signal,
		});
		// a level nothing was written with, say: nothing on stdout, and nothing to complain about
		if (
			out.lines.length === 0 &&
			out.stopped === null &&
			out.code !== 0 &&
			(out.code !== 1 || out.complained)
		)
			throw new NeoError("UNAVAILABLE", "The log cannot be read");
		return out;
	};

	const boots = async (signal?: AbortSignal): Promise<JournalBoots> => {
		const out = await journalctl(
			["--no-pager", "--quiet", "--list-boots", "--output=json"],
			LIMITS.journalBootsTimeoutMs,
			signal,
			// the list is one line
			LIMITS.journalKeptBytes,
		);
		let list: unknown;
		try {
			// too long is not the same as none
			const text = out.lines[0]?.text;
			list = text === null ? null : JSON.parse(text ?? "[]");
		} catch {
			list = null;
		}
		if (out.stopped !== null || !Array.isArray(list))
			throw new NeoError("UNAVAILABLE", "The log cannot be read");
		const ms = (value: unknown) => Math.floor(Number(value) / 1000);
		return {
			boots: (list as Fields[])
				.map((boot) => ({
					offset: Number(boot.index),
					id: String(boot.boot_id),
					first: ms(boot.first_entry),
					last: ms(boot.last_entry),
				}))
				.filter(
					(boot) =>
						Number.isSafeInteger(boot.offset) &&
						boot.offset <= 0 &&
						/^[0-9a-f]{32}$/.test(boot.id) &&
						boot.first >= 0 &&
						boot.last >= 0,
				)
				.sort((a, b) => b.offset - a.offset)
				.slice(0, JOURNAL_BOOTS_MAX),
		};
	};

	const bootOf = async (
		offset: number | undefined,
		signal?: AbortSignal,
	): Promise<string | null> => {
		if (offset === undefined) return null;
		if (offset === 0) return "0";
		const kept = (await boots(signal)).boots;
		const boot = kept.find((b) => b.offset === offset);
		if (!boot)
			throw new NeoError(
				"NOT_FOUND",
				kept.length <= 1
					? "Only this start is kept on this host"
					: "The log does not reach back to that start",
			);
		return boot.id;
	};

	/** The panel's own connection; null where there is none, or it is not known: then nothing is left out. */
	const connection = async (role: OpsRole): Promise<OwnConnection | null> => {
		if (role !== "worker") return null;
		const read = (path: string) => readFile(path, "utf8").catch(() => "");
		const [keys, passwd] = await Promise.all([
			read(deps.agentKeys ?? FIXED.agentKeys),
			read(deps.passwd ?? FIXED.passwd),
		]);
		return ownConnection(keys, passwd);
	};

	const read = async (
		args: JournalReadArgs,
		signal?: AbortSignal,
	): Promise<JournalPage> => {
		const problem = journalWindowProblem(args, Math.floor(now() / 1000));
		if (problem) throw new NeoError("INVALID", problem);
		const role = await roleOf(deps.envFile ?? FIXED.neoEnv);
		if (!journalSourcesOf(role).includes(args.source))
			throw new NeoError("NOT_FOUND", "This host has no such log");
		const boot = await bootOf(args.boot, signal);
		const own = await connection(role);
		const back = args.afterCursor === undefined;
		const search = args.grep?.toLowerCase();
		const since = args.since === undefined ? 0 : args.since * 1000;
		const start = args.beforeCursor ?? args.afterCursor;
		const until = performance.now() + readMs;
		const onward = new KeysAcrossEntries();

		/** The next entries from `cursor` on, in the order they are read, without keys. */
		const portion = async (cursor: string | undefined, want: number) => {
			const call = (step: JournalStep) =>
				journalctl(
					journalArgs(args, boot, step),
					Math.min(
						LIMITS.journalTimeoutMs,
						Math.max(1, Math.ceil(until - performance.now())),
					),
					signal,
				);
			const lines = want + 1 + (back ? CONTEXT : 0);
			const out = await call({ back, lines, cursor });
			let rows = out.lines.flatMap((line) => rowOf(line) ?? []);
			if (back && cursor && rows[0]?.cursor === cursor) rows = rows.slice(1);
			let keys = onward;
			if (back)
				// ended early, nobody knows what stands before the oldest one
				keys = new KeysAcrossEntries(out.stopped !== null);
			else if (
				cursor === args.afterCursor &&
				rows.some((row) => looksLikeKeyRest(row.plain))
			) {
				const before = await call({ back: true, lines: CONTEXT, cursor });
				for (const row of before.lines.flatMap((l) => rowOf(l) ?? []).reverse())
					keys.next(streamOf(row), row.plain);
			}
			for (const row of back ? [...rows].reverse() : rows)
				row.plain = keys.next(streamOf(row), row.plain);
			const isOwn = own ? ownEntries(rows, own) : [];
			const early = back ? rows.findIndex((row) => row.at < since) : -1;
			const inside = early === -1 ? rows : rows.slice(0, early);
			return {
				rows: inside.slice(0, want),
				isOwn,
				/** There are more in the time that was asked for. */
				beyond: inside.length > want || (early === -1 && out.stopped !== null),
				stopped: out.stopped,
			};
		};

		const entries: JournalEntry[] = [];
		let first: Row | null = null;
		let last: Row | null = null;
		let left = 0;
		let bytes = 1024;
		let looked = 0;
		let worked = 0;
		let more = true;
		let stopped: JournalPage["stopped"] = null;
		while (more && stopped === null && entries.length < args.limit) {
			if (looked >= LIMITS.journalRowsMax) stopped = "rows";
			else if (looked > 0 && performance.now() >= until) stopped = "time";
			if (stopped) break;
			const next = await portion(
				last?.cursor ?? start,
				search === undefined ? args.limit : LIMITS.journalPortion,
			);
			const begun = performance.now();
			let rested = begun;
			let done = 0;
			for (const row of next.rows) {
				if (entries.length === args.limit) break;
				const at = performance.now();
				if (worked + at - begun > workMs && looked > 0) {
					stopped = "time";
					break;
				}
				if (at - rested > 20) {
					await breathe();
					if (signal?.aborted)
						throw new NeoError("UNAVAILABLE", "The request was given up");
					rested = performance.now();
				}
				if (next.isOwn[done]) left += 1;
				else {
					const { entry, whole } = entryOf(row);
					if (search === undefined || whole.toLowerCase().includes(search)) {
						const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
						if (bytes + size > JOURNAL_ANSWER_BYTES) {
							stopped = "size";
							break;
						}
						bytes += size;
						entries.push(entry);
					}
				}
				first ??= row;
				last = row;
				done += 1;
				looked += 1;
			}
			worked += performance.now() - begun;
			more = next.beyond || done < next.rows.length;
			// what a search was given by an interrupted reading is a shorter portion; it goes on while there is time
			if (search === undefined || next.stopped === "time" || done === 0)
				stopped ??= next.stopped;
			if (search === undefined) break;
		}
		const newest = (back ? first : last)?.cursor ?? null;
		const oldest = (back ? last : first)?.cursor ?? null;
		return {
			entries: back ? entries : entries.reverse(),
			more,
			stopped,
			lookedTo: last?.at ?? null,
			older: oldest ?? args.beforeCursor ?? null,
			newer: newest ?? args.afterCursor ?? null,
			own: left,
		};
	};

	return {
		ops: {
			"journal.read": (args, ctx) => turn(() => read(args, ctx?.signal)),
			"journal.boots": (_args, ctx) => turn(() => boots(ctx?.signal)),
		},
		unitNames: [],
	};
}
