// Reading Claude Code's transcripts: which files a project has, and the rows in them that may be sent, in pieces after which the
// reading can stop. The order for every text: the filter (memory-rows), the rules for secret files, removing secrets, Claude
// Code's own removal, and only then cutting.

import type { MemoryRow } from "./memory.js";
import { namedPaths, programName } from "./memory-paths.js";
import {
	bashModeOutput,
	cutRow,
	prepareRow,
	resultsOf,
	splitRow,
	tildePath,
	usedBy,
} from "./memory-rows.js";
import {
	isSecretFile,
	namesSecretFile,
	removeSecrets,
} from "./memory-secrets.js";
import { type Api, inside, normalPath, parentOf, realPathOf } from "./state.js";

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

// --------------------------------------------------------------------------------------------------------------- places

export interface Scope {
	/** The project's folders. */
	roots: string[];
	/** Folders of projects without a Yes. */
	blocked: string[];
	/** Folders of projects with a Yes: a repository below the project that is one of them is sent too. */
	open: string[];
	homes: string[];
	since: number;
}

type Where = "own" | "system" | "other";

/**
 * Whether a folder's or file's content is the project's to send: inside its folders, not inside a folder answered otherwise,
 * not inside another repository below it, and with every link followed.
 */
function places($: Api, scope: Scope) {
	const known = new Map<string, Promise<boolean>>();
	// compared with `~` for the home folder, so that each way of writing it (a link, /var/home, /private) is one folder
	const spelled = (path: string) => tildePath(path, scope.homes);
	const within = (path: string, folder: string) =>
		inside(spelled(path), spelled(folder));
	const length = (folder: string) => normalPath(spelled(folder)).length;

	const worktreeOf = async (folder: string, root: string) => {
		const text = await $.fs.read(`${folder}/.git`).catch(() => "");
		const target = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
		return (
			target !== undefined &&
			within(
				target.startsWith("/") ? target : `${folder}/${target}`,
				`${root}/.git/worktrees`,
			)
		);
	};
	const nested = async (folder: string, root: string) => {
		for (
			let at = folder;
			within(at, root) && normalPath(spelled(at)) !== normalPath(spelled(root));
			at = parentOf(at)
		)
			if (
				(await $.fs.exists(`${at}/.git`)) &&
				!scope.open.some(
					(yes) => normalPath(spelled(yes)) === normalPath(spelled(at)),
				) &&
				!(await worktreeOf(at, root))
			)
				return true;
		return false;
	};
	/** The project's folder a path lies in, and whether a folder answered otherwise has it. */
	const lies = (path: string) => {
		const best = scope.roots
			.filter((root) => within(path, root))
			.sort((a, b) => length(b) - length(a))[0];
		const blocked = scope.blocked.some(
			(other) =>
				within(path, other) &&
				(best === undefined || length(other) >= length(best)),
		);
		return { best, blocked };
	};
	const judge = async (path: string, folder: string, anywhere: boolean) => {
		const { best, blocked } = lies(path);
		if (blocked) return false;
		if (best === undefined) return anywhere;
		return !(await nested(folder, best));
	};
	const kind = async (path: string): Promise<Where> => {
		const { best, blocked } = lies(path);
		if (blocked) return "other";
		if (best !== undefined) return (await nested(path, best)) ? "other" : "own";
		// the home folder, what is in it and what it is in
		const home =
			scope.homes.length === 0 ||
			scope.homes.some((h) => within(path, h) || inside(h, path));
		return home ? "other" : "system";
	};
	const placed = new Map<string, Promise<Where>>();
	const where = (path: string) => {
		let answer = placed.get(path);
		if (!answer) {
			answer = (async (): Promise<Where> => {
				const home = scope.homes[0];
				if (/^~(?:\/|$)/.test(path) && !home) return "other";
				const spelledOut = normalPath(path.replace(/^~(?=\/|$)/, home ?? "~"));
				const both = [
					await kind(spelledOut),
					await kind(await realPathOf($, spelledOut)),
				];
				return both.includes("other")
					? "other"
					: both.includes("system")
						? "system"
						: "own";
			})();
			placed.set(path, answer);
		}
		return answer;
	};
	const ask = (path: string, isFile: boolean) => {
		const key = `${isFile}:${path}`;
		let answer = known.get(key);
		if (!answer) {
			answer = (async () => {
				const folder = (p: string) => (isFile ? parentOf(p) : p);
				if (!(await judge(path, folder(path), isFile))) return false;
				const real = await realPathOf($, path);
				if (real === path) return true;
				return judge(real, folder(real), isFile);
			})();
			known.set(key, answer);
		}
		return answer;
	};
	return {
		/** A row is sent from a folder of the project only. */
		folder: (path: string) => ask(path, false),
		/** A file of the conversation may lie elsewhere, but not in a folder that was answered otherwise. */
		file: (path: string) => ask(path, true),
		/**
		 * Where a path leads: into the project, into what is not the project's to show (a folder answered otherwise, the rest
		 * of the home folder), or into the system.
		 */
		where,
	};
}

type Places = ReturnType<typeof places>;

const absolute = (file: string, cwd: string) => {
	if (file === "~" || file.startsWith("~/")) return file;
	return /^(?:\/|[A-Za-z]:|\\\\)/.test(file) ? file : `${cwd}/${file}`;
};

// ----------------------------------------------------------------------------------------------------------------- rows

/** Claude Code's own removal takes at most 100,000 characters at a time. */
const REDACT_MAX = 90_000;

async function redact($: Api, text: string): Promise<string> {
	let out = "";
	for (let rest = text; rest !== ""; ) {
		let end = rest.length;
		if (end > REDACT_MAX) {
			end = rest.lastIndexOf("\n", REDACT_MAX) + 1 || REDACT_MAX;
			const code = rest.charCodeAt(end - 1);
			if (code >= 0xd800 && code <= 0xdbff) end--;
		}
		out += await $.session.redact(rest.slice(0, end));
		rest = rest.slice(end);
	}
	return out;
}

// (a function declaration: the engine follows `$` across files into these only)
export async function clean($: Api, text: string): Promise<string> {
	return redact($, removeSecrets(text).text);
}

/** A command line that names a blocked folder, spelled out or with `~`; a folder around the project does not count. */
const namesBlocked = (command: string, scope: Scope) =>
	scope.blocked
		.filter((other) => !scope.roots.some((root) => inside(root, other)))
		.some((other) =>
			[other, tildePath(other, scope.homes)].some((spelled) =>
				command.includes(spelled),
			),
		);

/** A folder answered otherwise below a path that a command names: what it printed may be from there. */
const holdsBlocked = (path: string, scope: Scope) =>
	scope.blocked.some(
		(other) =>
			inside(other, path) && !scope.roots.some((root) => inside(root, other)),
	);

/**
 * What a command may show: all of it; its line without what it printed, where not everything in it can be followed; or the
 * program's name only, where it reaches outside the project.
 */
async function reach(
	command: string,
	cwd: string,
	scope: Scope,
	place: Places,
): Promise<"all" | "line" | "name"> {
	if (namesBlocked(command, scope)) return "name";
	const named = namedPaths(command, cwd, scope.homes[0] ?? "");
	if (named.tooMany) return "name";
	let doubt = named.doubt;
	for (const path of named.paths) {
		if ((await place.where(path)) === "other") return "name";
		doubt ||= holdsBlocked(path, scope);
	}
	return doubt ? "line" : "all";
}

const nameOf = (file: string) =>
	file
		.replace(/[\\/]+$/, "")
		.split(/[\\/]/)
		.at(-1) ?? "";

/** Whether a Glob's pattern leads out of the project by itself. */
async function globsOutside(
	pattern: string,
	cwd: string,
	place: Places,
): Promise<boolean> {
	const parts = pattern.split("/");
	const first = parts.findIndex((part) => /[*?[{]/.test(part));
	if (first < 0) return (await place.where(absolute(pattern, cwd))) !== "own";
	if (parts.slice(first).includes("..")) return true;
	const fixed = parts.slice(0, first).join("/");
	const folder = fixed || (pattern.startsWith("/") ? "/" : ".");
	return (await place.where(absolute(folder, cwd))) !== "own";
}

/** One prepared row as it may leave the computer, or nothing. */
async function finish(
	$: Api,
	row: MemoryRow,
	used: ReturnType<typeof usedBy>,
	cwd: string,
	scope: Scope,
	place: Places,
): Promise<MemoryRow | null> {
	const reached =
		used.command === undefined
			? "all"
			: await reach(used.command, cwd, scope, place);
	if (reached === "name") {
		const { uuid, at, lane } = row;
		const text = await clean($, programName(used.command as string));
		return cutRow({
			uuid,
			at,
			kind: "command",
			text,
			outputLeftOut: true,
			...(lane ? { lane } : {}),
		});
	}
	let { text, output, file } = row;
	if (row.kind === "change" && file && isSecretFile(file)) return null;
	if (row.kind === "change" || row.kind === "read") {
		const files = [file, ...(row.kind === "read" ? text.split("\n") : [])];
		for (const [index, name] of files.entries()) {
			// a search's text is its command line, which is not a file
			if (!name || (index > 0 && /\s/.test(name))) continue;
			if (!(await place.file(absolute(name, cwd)))) return null;
		}
	}
	// a file outside the project, used by a tool, gives its name only
	if (used.command === undefined && row.kind !== "command") {
		const tool = used.tool ?? "";
		const outside =
			file !== undefined && (await place.where(absolute(file, cwd))) !== "own";
		const searches = tool === "Grep" || tool === "Glob" || tool === "LS";
		if (
			searches &&
			(outside ||
				(tool === "Glob" &&
					(await globsOutside(used.pattern ?? "", cwd, place))))
		) {
			if (tool === "LS") return null;
			text = tool;
			file = undefined;
		} else if (outside) {
			file = nameOf(file as string);
			if (row.kind === "change") text = file;
		}
	}
	const secret = row.kind === "command" && namesSecretFile(text);
	// what it printed may be from elsewhere, or be what the secret file holds; the row says only that it is not there
	const leftOut = row.kind === "command" && (secret || reached === "line");
	if (reached === "line" || secret) output = undefined;
	if (secret) {
		// a heredoc or here-string writes into such a file what follows the first line
		if (/<<|@["']/.test(text)) text = `${text.split("\n")[0]}\n[left out]`;
	}
	text = await clean($, text);
	output = output === undefined ? undefined : await clean($, output);
	file = file === undefined ? undefined : await clean($, file);
	if (row.kind === "read")
		text = text
			.split("\n")
			.map((line) => tildePath(line, scope.homes))
			.join("\n");
	if (file !== undefined) file = tildePath(file, scope.homes);
	if (row.kind !== "read" && text.trim() === "") return null;
	const { output: _, file: __, ...rest } = row;
	return cutRow({
		...rest,
		text,
		...(output?.trim() ? { output } : {}),
		...(leftOut ? { outputLeftOut: true } : {}),
		...(file && file.length <= 4096 ? { file } : {}),
	});
}

export interface Segment {
	/** Where the next reading starts once these rows are confirmed. */
	end: number;
	rows: MemoryRow[];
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

/**
 * The next part of a file from `from` on: segments in order, each ending where no command is still waiting for its result.
 * `more`: there is more to read after the last segment.
 */
export async function readSegments(
	$: Api,
	file: LogFile,
	from: number,
	scope: Scope,
): Promise<{ segments: Segment[]; more: boolean }> {
	const bytes = await chunk($, file, from);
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
		start = stop + 1;
	}
	const whole = from + bytes.length >= file.size;
	if (lines.length === 0)
		return bytes.length >= LINE_MAX
			? { segments: [{ end: from + bytes.length, rows: [] }], more: !whole }
			: { segments: [], more: false };

	const results = new Map<string, { line: number; output: string }>();
	lines.forEach(({ row }, line) => {
		for (const { id, output } of resultsOf(row))
			results.set(id, { line, output });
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

	const place = places($, scope);
	const segments: Segment[] = [];
	let next = 0;
	for (const end of ends) {
		const rows: MemoryRow[] = [];
		for (; next <= end; next++) {
			const { row } = lines[next] as Line;
			const cwd = row?.cwd;
			if (!row || typeof cwd !== "string") continue;
			for (const part of splitRow(row)) {
				const call = calls(part as Json)[0];
				const prepared = prepareRow({
					...(part as Json),
					toolOutput: call ? results.get(call)?.output : undefined,
					lane: file.lane,
				});
				if (!prepared || !(prepared.at >= scope.since)) continue;
				if (!(await place.folder(cwd))) continue;
				const used = usedBy(part);
				const finished = await finish($, prepared, used, cwd, scope, place);
				if (finished) rows.push(finished);
			}
		}
		segments.push({ end: (lines[end] as Line).end, rows });
	}
	const reached = segments.at(-1)?.end ?? from;
	return { segments, more: !whole && reached > from };
}
