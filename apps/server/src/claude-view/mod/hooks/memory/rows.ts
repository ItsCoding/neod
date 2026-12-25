// Reading Claude Code's transcripts: which files a project has, and the rows in them that may be sent, in pieces after which the
// reading can stop. What may be sent of a row is the gate's to say.

import type { Gate } from "./gate.js";
import type { MemoryRow } from "./memory.js";
import { bashModeOutput, resultsOf, splitRow } from "./memory-rows.js";
import type { Api, Went } from "./state.js";

/** One read of `$.fs.read` takes at most this. */
const CHUNK = 4 * 1024 * 1024;
/** A longer line (pictures, attached files) is passed over unread. */
const LINE_MAX = 32 * 1024 * 1024;
/** A command without a result in a file nothing was written to for this long will not get one. */
const STALE_MS = 3_600_000;
const NEWLINE = 10;
const SESSION = /^[A-Za-z0-9_-]{1,100}$/;

// ---------------------------------------------------------------------------------------------------------------- files

export interface LogFile {
	path: string;
	session: string;
	/** A subagent's file: its agent's id. */
	lane?: string;
	size: number;
	mtimeMs: number;
	/** Of the session that runs here. */
	current: boolean;
}

/** The transcripts in one folder, the subagents' after their sessions'. */
export async function logFiles(
	$: Api,
	dir: string,
	current: string,
): Promise<LogFile[]> {
	const entries = await $.fs.list(dir).catch(() => []);
	const sessions: LogFile[] = [];
	const agents: LogFile[] = [];
	for (const entry of entries) {
		const session = entry.name.replace(/\.jsonl$/, "");
		if (!SESSION.test(session) || session.startsWith("agent-")) continue;
		if (entry.kind === "file" && entry.name.endsWith(".jsonl"))
			sessions.push({
				path: `${dir}/${entry.name}`,
				session,
				size: entry.size,
				mtimeMs: entry.mtimeMs,
				current: session === current,
			});
		if (entry.kind !== "dir") continue;
		const folder = `${dir}/${entry.name}/subagents`;
		for (const file of await $.fs.list(folder).catch(() => [])) {
			const lane = /^agent-([A-Za-z0-9_-]{1,100})\.jsonl$/.exec(file.name)?.[1];
			if (file.kind === "file" && lane)
				agents.push({
					path: `${folder}/${file.name}`,
					session,
					lane,
					size: file.size,
					mtimeMs: file.mtimeMs,
					current: session === current,
				});
		}
	}
	const newest = (a: LogFile, b: LogFile) =>
		Number(b.current) - Number(a.current) || b.mtimeMs - a.mtimeMs;
	return [...sessions.sort(newest), ...agents.sort(newest)];
}

type Bytes = Uint8Array<ArrayBuffer>;
const decode64 = (text: string): Bytes =>
	(Uint8Array as unknown as { fromBase64: (s: string) => Bytes }).fromBase64(
		text,
	);

export async function readRange(
	$: Api,
	path: string,
	offset: number,
	length: number,
): Promise<Bytes> {
	return decode64(
		(await $.fs.read(path, { as: "bytes", offset, length })).base64,
	);
}

/** From `from`, whole lines: one read, or as many as the first line needs. */
async function chunk($: Api, file: LogFile, from: number): Promise<Bytes> {
	let bytes = await readRange($, file.path, from, CHUNK);
	while (
		!bytes.includes(NEWLINE) &&
		from + bytes.length < file.size &&
		bytes.length < LINE_MAX
	) {
		const more = await readRange($, file.path, from + bytes.length, CHUNK);
		if (more.length === 0) break;
		const joined = new Uint8Array(bytes.length + more.length);
		joined.set(bytes);
		joined.set(more, bytes.length);
		bytes = joined;
	}
	return bytes;
}

// ----------------------------------------------------------------------------------------------------------------- rows

export interface Segment {
	/** Where the next reading starts once these rows are confirmed. */
	end: number;
	rows: MemoryRow[];
	/** Where the last answer's calls may have left the session, for the reading that goes on from here. */
	went?: Went;
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Json)
		: null;

interface Line {
	end: number;
	row: Json | null;
}

const parts = (row: Json | null): Json[] => {
	const content = object(row?.message)?.content;
	return Array.isArray(content)
		? content.map(object).filter((part): part is Json => part !== null)
		: [];
};

/** The calls of a line that print something later: shell tools, and a command typed with `!`. */
function calls(row: Json | null): string[] {
	if (row?.type === "assistant")
		return parts(row)
			.filter(
				(part) =>
					part.type === "tool_use" &&
					(part.name === "Bash" || part.name === "PowerShell"),
			)
			.map((part) => String(part.id));
	const content = object(row?.message)?.content;
	return row?.type === "user" &&
		typeof content === "string" &&
		content.startsWith("<bash-input>")
		? [String(row.uuid)]
		: [];
}

/** A row after which a result still missing will not come: a new answer, or something the person typed. */
const movedOn = (call: Json, later: Json | null) =>
	(later?.type === "assistant" &&
		object(later.message)?.id !== object(call.message)?.id) ||
	(later?.type === "user" && object(later.origin)?.kind === "human");

/** The next lines of a file, not judged yet. */
export interface Read {
	lines: Line[];
	length: number;
	/** When the newest of them was written, by its own word. */
	newest: number;
}

export async function readLines(
	$: Api,
	file: LogFile,
	from: number,
): Promise<Read> {
	const bytes = await chunk($, file, from);
	let newest = 0;
	const lines: Line[] = [];
	const decoder = new TextDecoder();
	for (let start = 0; ; ) {
		const stop = bytes.indexOf(NEWLINE, start);
		if (stop < 0) break;
		let row: Json | null = null;
		try {
			row = object(JSON.parse(decoder.decode(bytes.subarray(start, stop))));
		} catch {
			// half a line, or not a row
		}
		lines.push({ end: from + stop + 1, row });
		newest = Math.max(newest, Date.parse(String(row?.timestamp)) || 0);
		start = stop + 1;
	}
	return { lines, length: bytes.length, newest };
}

/** How many folders a session may be in before nobody can say. */
const FOLDERS_MAX = 8;
const answerOf = (row: Json | null): string | undefined => {
	const id = row?.type === "assistant" && object(row.message)?.id;
	return typeof id === "string" ? id : undefined;
};
const toolOf = (part: Json | undefined): { name: string; command: string } => ({
	name: String(part?.name),
	command: String(object(part?.input)?.command ?? ""),
});
const callsOf = (row: Json | null): Json[] =>
	parts(row).filter((part) => part.type === "tool_use");

/**
 * The lines in order as segments, each ending where no command is still waiting for its result. `more`: there is more to read
 * after the last segment.
 */
export async function readSegments(
	$: Api,
	file: LogFile,
	from: number,
	{ lines, length }: Read,
	gate: Gate,
	/** Told of the folder of a row that is not the project's: the session went on somewhere else. */
	elsewhere: (cwd: string) => void = () => {},
	/** Where the last answer before `from` may have left the session. */
	before?: Went,
): Promise<{
	segments: Segment[];
	more: boolean;
	/** The folder of the first row that waits: nothing from there on is dealt with. */
	held?: string;
}> {
	const whole = from + length >= file.size;
	if (lines.length === 0)
		return length >= LINE_MAX
			? { segments: [{ end: from + length, rows: [] }], more: !whole }
			: { segments: [], more: false };

	const results = new Map<
		string,
		{ line: number; output: string; cwd?: unknown }
	>();
	lines.forEach(({ row }, line) => {
		for (const { id, output } of resultsOf(row))
			results.set(id, { line, output, cwd: row?.cwd });
		const typed = bashModeOutput(row);
		if (typed) results.set(typed.parent, { line, output: typed.output });
	});

	const stale =
		whole && !file.current && (await $.clock.now()) - file.mtimeMs > STALE_MS;
	/** Where each safe piece ends (index of its last line). */
	const ends: number[] = [];
	let open = -1;
	for (const [index, { row }] of lines.entries()) {
		for (const id of calls(row)) {
			const result = results.get(id);
			if (result) open = Math.max(open, result.line);
			else if (
				!stale &&
				!lines.slice(index + 1).some((l) => movedOn(row as Json, l.row))
			)
				open = Number.POSITIVE_INFINITY;
		}
		if (open <= index) ends.push(index);
	}
	// one read without a single safe end: the results are too far away to wait for
	if (ends.length === 0 && !whole) ends.push(lines.length - 1);
	// what waits is not passed over, and nothing behind it is: the reading goes on there
	let held: string | undefined;
	const stop = lines.findIndex(({ row }) => {
		held =
			typeof row?.cwd === "string"
				? gate.heldAt(row.cwd, Date.parse(String(row.timestamp)))
				: undefined;
		return held !== undefined;
	});
	if (stop >= 0) while ((ends.at(-1) ?? -1) >= stop) ends.pop();

	let went = before;
	/** Whether a call surely leaves the session in the folder it was in. */
	const isStill = async (
		part: Json,
		from: readonly string[],
	): Promise<boolean> => {
		const { name, command } = toolOf(part);
		if (name === "Bash") return gate.isStill(command, from);
		return name !== "PowerShell" && !/worktree/i.test(name);
	};
	/**
	 * Where the session may be after a call. Claude Code writes the calls of one answer with the folder it had before the first
	 * of them, so the grammar says where each may have led. The result's own folder is taken as new only where it is one the
	 * call cannot have started in: then something moved the session, and nothing but this call when none after it can.
	 */
	const after = async (
		part: Json,
		starts: string[] | null,
		line: number,
		at: number,
	): Promise<string[] | null> => {
		const { name, command } = toolOf(part);
		const result = results.get(String(part.id));
		const noted = typeof result?.cwd === "string" ? result.cwd : undefined;
		const id = answerOf(lines[line]?.row ?? null);
		const later = lines
			.slice(line, result?.line ?? line)
			.flatMap(({ row }, n) =>
				answerOf(row) === id
					? callsOf(row).filter((_, i) => n > 0 || i > at)
					: [],
			);
		if (starts && noted !== undefined && !starts.includes(noted)) {
			let still = true;
			for (const call of later) still &&= await isStill(call, [noted]);
			if (still) return [noted];
		}
		const ends = (await isStill(part, starts ?? []))
			? starts
			: name === "Bash" && starts
				? await gate.leaves(command, starts)
				: null;
		if (!ends) return null;
		const all = new Set([...ends, ...(noted === undefined ? [] : [noted])]);
		return all.size > FOLDERS_MAX ? null : [...all];
	};

	const segments: Segment[] = [];
	let next = 0;
	for (const end of ends) {
		const rows: MemoryRow[] = [];
		for (; next <= end; next++) {
			const { row } = lines[next] as Line;
			const cwd = row?.cwd;
			if (!row || typeof cwd !== "string") continue;
			const id = answerOf(row);
			if (id !== undefined && went?.id !== id) went = { id, folders: [cwd] };
			else if (id !== undefined && went?.folders && !went.folders.includes(cwd))
				went = { id, folders: [...went.folders, cwd] };
			const mine = await gate.belongs(cwd);
			if (!mine) elsewhere(cwd);
			let at = -1;
			for (const part of splitRow(row)) {
				const call = calls(part as Json)[0];
				const starts = id === undefined ? [cwd] : (went?.folders ?? null);
				const [use] = id === undefined ? [] : callsOf(part as Json);
				if (use && id !== undefined)
					went = { id, folders: await after(use, starts, next, ++at) };
				if (!mine) continue;
				const passed = await gate.pass(
					{
						...(part as Json),
						toolOutput: call ? results.get(call)?.output : undefined,
						lane: file.lane,
					},
					cwd,
					starts,
				);
				if (passed) rows.push(passed);
			}
		}
		segments.push({
			end: (lines[end] as Line).end,
			rows,
			...(went ? { went } : {}),
		});
	}
	const reached = segments.at(-1)?.end ?? from;
	return held === undefined
		? { segments, more: !whole && reached > from }
		: { segments, more: false, held };
}
