// What claude-mem collected on this computer, for neod. Its own service on this computer is asked, only to read, and only at
// 127.0.0.1. A note or summary leaves only when the folder of its conversation is answered Yes and the gate that rows go
// through says so, or, for a folder that is gone, under the project name the owner gave a neod project. Nothing is read for
// sending before the owner pressed Import for this computer. All of it goes on in small pieces, never in the way of a turn,
// and where it stopped; nothing here logs a word of a note.

import {
	type ClaudeMemObservation,
	type ClaudeMemSummary,
	claudeMemTexts,
	isObservation,
	isSummary,
	mapObservation,
	mapSummary,
} from "./memory-claude-mem-map.js";
import { cleanNote, cleanSummary } from "./memory-note-clean.js";
import { plainName } from "./memory-rows.js";
import { readRange } from "./rows.js";
import type { Reply } from "./send.js";
import {
	type Api,
	inside,
	loadProjects,
	normalPath,
	type Projects,
	realPathOf,
} from "./state.js";

/** Notes asked of claude-mem at once, and sent to neod at once. */
const AT_ONCE = 100;
/** So many times that many, then a pause. */
const PIECES = 5;
const PAGES = 100;
const CALL_MS = 8_000;
/** So many folders and names neod is told of. */
const NAMED_MAX = 200;
const HEAD = 65_536;

const KEY = "claudemem";

const SHAPE =
	"neod memory: claude-mem on this computer answers in a way neod cannot read, so its notes are not imported. Nothing was changed there.";
const REJECTED =
	"neod memory: neod did not take what claude-mem holds, so the import stopped here. Update neod and start it again.";

/** What neod wants, as its hello says it. */
export interface Wanted {
	/** Claude-mem projects without a folder that the owner gave a neod project. */
	names: string[];
	/** Folders answered Yes that the owner left out. */
	skip: string[];
	/** Another one for each time the owner starts the import. */
	run: number;
}

/** What this process knows of the import. */
export interface Importing {
	wanted: Wanted | null;
	/** The owner asked to see the names of the projects without a folder. */
	showNames: boolean;
	/** neod was told what is here. */
	told: boolean;
	/** Left for the next session: a folder that cannot be judged now, or one neod does not take. */
	held: Set<string>;
	/** What was wanted when the end was reached. */
	done: string;
	warned: boolean;
}

export const newImporting = (): Importing => ({
	wanted: null,
	showNames: false,
	told: false,
	held: new Set(),
	done: "",
	warned: false,
});

/** What the hello said of the import. */
export function heardImport(
	run: Importing,
	wanted: unknown,
	showNames: unknown,
): void {
	const given = (wanted ?? null) as Partial<Wanted> | null;
	const texts = (list: unknown): string[] =>
		Array.isArray(list)
			? list.filter((entry): entry is string => typeof entry === "string")
			: [];
	run.wanted =
		given && typeof given.run === "number"
			? {
					names: texts(given.names),
					skip: texts(given.skip),
					run: given.run,
				}
			: null;
	run.showNames = showNames === true;
}

/** A folder answered Yes, as it may send now. */
export interface ImportFolder {
	yesAt?: number;
	/** Nothing written there before this is sent. */
	floor: (cwd: string) => number;
	/** Whether a folder or a file is this project's, as rows are judged. */
	holds: (path: string, cwd: string) => Promise<boolean>;
	/** A text as it may leave. */
	cut: (text: string) => Promise<string>;
}

/** A folder as it was judged for this piece of the import. */
type Judged = ImportFolder | "later" | "held" | null;

export interface ImportHost {
	/** To neod; blocked when nothing may leave the computer. */
	post: (body: Record<string, unknown>) => Promise<Reply>;
	/**
	 * A folder answered Yes. "unheard": neod has not been asked about it yet; "later": its Yes is not in effect yet;
	 * "held": it cannot be judged in this session; null: it is not to be sent.
	 */
	folder: (localId: string) => Promise<Judged | "unheard">;
	/** A text of a folder that is gone, as it may leave: what the secret files of the known projects hold is cut. */
	cut: (text: string) => Promise<string>;
}

/** What is kept on this computer about how far the import is. */
interface Kept {
	run: number;
	/** How far the notes were counted, and how many there were. */
	counted: number;
	seen: number;
	folders: Record<string, number>;
	names: Record<string, number>;
	/** For each folder or name: the number up to which its notes are done. */
	at: Record<string, number>;
	/** The same for summaries, by their time. */
	sum: Record<string, number>;
	left: {
		kind: number;
		empty: number;
		older: number;
		outside: number;
		unsafe: number;
	};
}

const noneLeft = (): Kept["left"] => ({
	kind: 0,
	empty: 0,
	older: 0,
	outside: 0,
	unsafe: 0,
});

async function load($: Api): Promise<Kept> {
	const kept = ((await $.store.get(KEY)) ?? {}) as Partial<Kept>;
	return {
		run: kept.run ?? 0,
		counted: kept.counted ?? 0,
		seen: kept.seen ?? 0,
		folders: { ...kept.folders },
		names: { ...kept.names },
		at: { ...kept.at },
		sum: { ...kept.sum },
		left: { ...noneLeft(), ...kept.left },
	};
}

// --------------------------------------------------------------------------------------------------------------- claude-mem

/** The home folder as the environment names it. */
// (a function declaration: the engine follows `$` across files into these only)
async function homeOf($: Api): Promise<string> {
	return (
		(await $.env.get("HOME")) ??
		(await $.env.get("USERPROFILE")) ??
		""
	).replace(/[\\/]+$/, "");
}

/** The port claude-mem's service says it has; null: there is none here. */
async function portOf($: Api): Promise<number | null> {
	const dir =
		(await $.env.get("CLAUDE_MEM_DATA_DIR")) ??
		`${await homeOf($)}/.claude-mem`;
	try {
		const { port } = JSON.parse(await $.fs.read(`${dir}/worker.pid`)) as {
			port?: unknown;
		};
		return Number.isInteger(port) &&
			(port as number) > 0 &&
			(port as number) < 65_536
			? (port as number)
			: null;
	} catch {
		return null;
	}
}

type Answer =
	| { why: "ok"; data: unknown }
	| { why: "away" }
	| { why: "shape"; status?: number };

/** One question to claude-mem: at this computer only, no redirect followed. */
async function ask(
	$: Api,
	port: number,
	path: string,
	body?: unknown,
): Promise<Answer> {
	let reply: { status: number; text: string };
	try {
		reply = await $.http.fetch(`http://127.0.0.1:${port}${path}`, {
			method: body === undefined ? "GET" : "POST",
			...(body === undefined
				? {}
				: {
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body),
					}),
			redirect: "manual",
			timeoutMs: CALL_MS,
		});
	} catch {
		return { why: "away" };
	}
	if (reply.status >= 500) return { why: "away" };
	if (reply.status !== 200) return { why: "shape", status: reply.status };
	try {
		return { why: "ok", data: JSON.parse(reply.text) };
	} catch {
		return { why: "shape" };
	}
}

const object = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object"
		? (value as Record<string, unknown>)
		: {};

/** The highest number of a note; 0: it holds none. */
async function newestOf(
	$: Api,
	port: number,
): Promise<number | "away" | "shape"> {
	const answer = await ask($, port, "/api/observations?limit=1");
	if (answer.why !== "ok") return answer.why;
	const { items, hasMore } = object(answer.data);
	if (!Array.isArray(items) || typeof hasMore !== "boolean") return "shape";
	if (items.length === 0) return 0;
	const { id } = object(items[0]);
	return Number.isSafeInteger(id) ? (id as number) : "shape";
}

// ------------------------------------------------------------------------------------------------------- whose it is

/** Where a conversation was: its folder; "gone": Claude Code has it no more; "unknown": it cannot be told. */
type Was = { cwd: string } | "gone" | "unknown";

interface Looked {
	projects: Projects;
	/** Claude Code's id of each of claude-mem's sessions met. */
	sessions: Map<string, string | null>;
	was: Map<string, Was>;
	transcripts?: { base: string; dirs: string[] };
	/** Names of projects without a folder that are not to be named: of a folder here that is not answered Yes. */
	refused: Set<string>;
	folders: Map<string, Judged>;
}

const lastPart = (path: string) =>
	path
		.replace(/[\\/]+$/, "")
		.split(/[\\/]/)
		.at(-1) ?? "";

/** A claude-mem project's name as neod takes one; null: none. */
export function importName(name: string | null): string | null {
	const flat = (name ?? "").replace(/[\\/]+/g, "-").trim();
	if (flat === "" || [".", "..", "~"].includes(flat)) return null;
	return plainName(flat);
}

function refusedNames(projects: Projects): Set<string> {
	const refused = new Set<string>();
	for (const project of Object.values(projects))
		if (project.answer !== "yes")
			for (const name of [project.name, ...project.roots.map(lastPart)])
				refused.add(name.toLowerCase());
	return refused;
}

/** Whether a name of claude-mem, or a part of a worktree's, is one of a folder that is not answered Yes. */
const isRefused = (refused: Set<string>, name: string | null): boolean =>
	[name ?? "", importName(name) ?? "", ...(name ?? "").split(/[\\/]/)].some(
		(part) => part !== "" && refused.has(part.toLowerCase()),
	);

async function wasIn($: Api, looked: Looked, id: string): Promise<Was> {
	const known = looked.was.get(id);
	if (known) return known;
	const found = await lookUp($, looked, id);
	looked.was.set(id, found);
	return found;
}

async function lookUp($: Api, looked: Looked, id: string): Promise<Was> {
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return "unknown";
	try {
		if (!looked.transcripts) {
			const { transcriptPath } = await $.session.info();
			const base = transcriptPath.replace(/[\\/][^\\/]*[\\/][^\\/]*$/, "");
			const dirs = (await $.fs.list(base))
				.filter((entry) => entry.kind === "dir")
				.map((entry) => entry.name);
			looked.transcripts = { base, dirs };
		}
		for (const dir of looked.transcripts.dirs) {
			const path = `${looked.transcripts.base}/${dir}/${id}.jsonl`;
			if (!(await $.fs.exists(path))) continue;
			const head = new TextDecoder().decode(await readRange($, path, 0, HEAD));
			for (const line of head.split("\n")) {
				try {
					const { cwd } = object(JSON.parse(line));
					if (typeof cwd === "string" && cwd !== "") return { cwd };
				} catch {
					// half a line at the end
				}
			}
			return "unknown";
		}
		return "gone";
	} catch {
		return "unknown";
	}
}

/** Whose a note or summary is: a folder answered Yes, a project without a folder, or nobody's that may be named. */
type Target =
	| { type: "folder"; key: string; localId: string; cwd: string; root: string }
	| { type: "name"; key: string; name: string }
	| null;

async function targetOf(
	$: Api,
	looked: Looked,
	session: string | null,
	project: string | null,
): Promise<Target> {
	const was = session === null ? "gone" : await wasIn($, looked, session);
	if (was === "unknown") return null;
	const unfiled = (): Target => {
		const name = importName(project);
		return name === null || isRefused(looked.refused, project)
			? null
			: { type: "name", key: `n:${name}`, name };
	};
	if (was === "gone") return unfiled();
	const real = await realPathOf($, was.cwd);
	let best: { of: Projects[string]; root: string } | undefined;
	for (const one of Object.values(looked.projects))
		for (const root of one.roots) {
			if (!inside(was.cwd, root) && !inside(real, root)) continue;
			if (best && normalPath(best.root).length >= normalPath(root).length)
				continue;
			best = { of: one, root };
		}
	if (best) {
		if (best.of.answer !== "yes") return null;
		// a folder of it that is gone (a worktree, say): the owner decides by its name, where older things may go at all
		if (!(await $.fs.exists(best.root)))
			return best.of.older === true ? unfiled() : null;
		return {
			type: "folder",
			key: `p:${best.of.localId}`,
			localId: best.of.localId,
			cwd: was.cwd,
			root: best.root,
		};
	}
	// a folder that is there and was never answered for: nothing of it, not even its name
	return (await $.fs.exists(was.cwd)) ? null : unfiled();
}

// ----------------------------------------------------------------------------------------------------- from a note to neod's

type Left = keyof Kept["left"];

/** A path as claude-mem names it, from the folder of the conversation. */
function absolute(file: string, cwd: string, home: string): string {
	const at = file.trim().replace(/^~(?=\/|$)/, home || "~");
	return normalPath(/^(?:\/|[A-Za-z]:|\\\\)/.test(at) ? at : `${cwd}/${at}`);
}

/** The note as it may leave, or why it does not. */
async function noteFor(
	host: ImportHost,
	o: ClaudeMemObservation,
	target: NonNullable<Target>,
	folder: ImportFolder | null,
	home: string,
): Promise<Record<string, unknown> | { left: Left }> {
	let named = [
		...claudeMemTexts(o.files_modified),
		...claudeMemTexts(o.files_read),
	];
	if (folder && target.type === "folder") {
		// a repository of its own below the folder, or a folder where another project stands now, is not this project's
		if (!(await folder.holds(target.cwd, target.cwd)))
			return { left: "outside" };
		named = named.map((file) => absolute(file, target.cwd, home));
		// a note that names a file outside the project tells of what is there
		for (const file of named)
			if (!(await folder.holds(file, target.cwd))) return { left: "outside" };
	}
	const cut = folder ? folder.cut : host.cut;
	const each = async (texts: string[]) => {
		const out: string[] = [];
		for (const text of texts) out.push(await cut(text));
		return out;
	};
	const one = async (text: string | null) =>
		text === null ? null : await cut(text);
	// cut before it is shortened: half a value would not be known as one
	const mapped = mapObservation(
		{
			...o,
			title: await one(o.title),
			subtitle: await one(o.subtitle),
			narrative: await one(o.narrative),
			text: o.narrative?.trim() ? null : await one(o.text),
			facts: await each(claudeMemTexts(o.facts)),
			files_modified: await each(named),
			files_read: null,
		},
		target.type === "folder" ? target.root : "",
	);
	if ("left" in mapped) return { left: mapped.left };
	if (
		folder &&
		target.type === "folder" &&
		mapped.at < folder.floor(target.cwd)
	)
		return { left: "older" };
	const clean = cleanNote(mapped);
	return clean
		? { kind: mapped.kind, ...clean, at: mapped.at }
		: { left: "unsafe" };
}

async function summaryFor(
	host: ImportHost,
	s: ClaudeMemSummary,
	target: NonNullable<Target>,
	folder: ImportFolder | null,
): Promise<Record<string, unknown> | { left: Left }> {
	if (
		folder &&
		target.type === "folder" &&
		!(await folder.holds(target.cwd, target.cwd))
	)
		return { left: "outside" };
	const cut = folder ? folder.cut : host.cut;
	const one = async (text: string | null) =>
		text === null ? null : await cut(text);
	const mapped = mapSummary({
		...s,
		request: await one(s.request),
		completed: await one(s.completed),
		learned: await one(s.learned),
		next_steps: await one(s.next_steps),
	});
	if ("left" in mapped) return { left: mapped.left };
	if (
		folder &&
		target.type === "folder" &&
		mapped.at < folder.floor(target.cwd)
	)
		return { left: "older" };
	const clean = cleanSummary(mapped);
	return clean ? { ...clean, at: mapped.at } : { left: "unsafe" };
}

// ----------------------------------------------------------------------------------------------------------------- the step

/** "more": there is more to do after a pause; "again": neod is to be asked about a folder first. */
export type ImportOutcome = "ok" | "more" | "again" | "away" | "wait";

/** What is wanted, as one text: another one, or another folder answered Yes, and the end is not the end. */
const signature = (run: Importing, projects: Projects) =>
	JSON.stringify([
		run.wanted,
		run.showNames,
		Object.values(projects)
			.filter((p) => p.answer === "yes")
			.map((p) => p.localId),
	]);

function said($: Api, run: Importing, sentence: string): void {
	if (run.warned) return;
	run.warned = true;
	$.ui.log(sentence);
}

/** What is here, as far as it was looked at: of folders answered Yes the numbers, of others only how many. */
function foundOf(
	run: Importing,
	kept: Kept,
	projects: Projects,
	newest: number,
	stopped?: true,
): Record<string, unknown> {
	const refused = refusedNames(projects);
	const folders = Object.entries(kept.folders)
		.filter(([localId]) => projects[localId]?.answer === "yes")
		.slice(0, NAMED_MAX)
		.map(([localId, notes]) => ({ localId, notes }));
	const names = Object.entries(kept.names)
		.filter(([name]) => !isRefused(refused, name))
		.slice(0, NAMED_MAX);
	return {
		total: kept.counted >= newest ? kept.seen : newest,
		folders,
		unfiled: names.length,
		...(run.showNames
			? { names: names.map(([name, notes]) => ({ name, notes })) }
			: {}),
		...(stopped ? { stopped } : {}),
	};
}

async function tell(
	host: ImportHost,
	run: Importing,
	found: Record<string, unknown>,
): Promise<ImportOutcome> {
	const reply = await host.post({ v: 1, found });
	if (reply.why === "wait") return "wait";
	// a neod that does not know the import (404) is told nothing more
	if (reply.why === "away" && reply.status !== 404) return "away";
	run.told = true;
	return "ok";
}

/**
 * One piece of the import. Before the owner asked for it, neod is told once that claude-mem is here and about how many notes
 * it holds, and nothing is read of them.
 */
export async function importStep(
	$: Api,
	host: ImportHost,
	run: Importing,
): Promise<ImportOutcome> {
	const on = run.wanted !== null;
	if (!on && !run.showNames && run.told) return "ok";
	const projects = await loadProjects($);
	if ((on || run.showNames) && run.done === signature(run, projects))
		return "ok";
	const port = await portOf($);
	if (port === null) return "ok";
	const newest = await newestOf($, port);
	// not running now: it is looked at again later
	if (newest === "away") return "ok";
	const kept = await load($);
	const stop = async (): Promise<ImportOutcome> => {
		said($, run, SHAPE);
		run.done = signature(run, projects);
		run.told = true;
		const told = await tell(
			host,
			run,
			foundOf(run, kept, projects, newest === "shape" ? 0 : newest, true),
		);
		return told === "wait" ? "wait" : "ok";
	};
	if (newest === "shape") return stop();
	if (!on && !run.showNames)
		return tell(host, run, foundOf(run, kept, projects, newest));

	const wanted = run.wanted;
	// the owner started anew: everything is looked at again, and neod knows what it has
	if (wanted && kept.run !== wanted.run)
		Object.assign(kept, {
			run: wanted.run,
			counted: 0,
			at: {},
			sum: {},
			left: noneLeft(),
		});
	const targets = wanted
		? [
				...Object.values(projects)
					.filter((p) => p.answer === "yes" && !wanted.skip.includes(p.localId))
					.map((p) => `p:${p.localId}`),
				...wanted.names.map((name) => `n:${name}`),
			].filter((key) => !run.held.has(key))
		: [];
	for (const key of targets) kept.at[key] ??= 0;
	const start = Math.min(
		kept.counted,
		...targets.map((key) => kept.at[key] as number),
	);
	// from the first note on, everything is counted anew
	if (start === 0)
		Object.assign(kept, { counted: 0, seen: 0, folders: {}, names: {} });

	const looked: Looked = {
		projects,
		sessions: new Map(),
		was: new Map(),
		refused: refusedNames(projects),
		folders: new Map(),
	};
	const home = await homeOf($);
	const save = () => $.store.set(KEY, kept);

	/** Those whose Yes is not in effect yet: nothing of them moves on, and the end is not the end. */
	const notYet = new Set<string>();
	const waits = (key: string) => run.held.has(key) || notYet.has(key);
	/** The folder of a target; a name has none. */
	const folderOf = async (
		target: NonNullable<Target>,
	): Promise<Judged | "unheard"> => {
		if (target.type === "name") return null;
		const known = looked.folders.get(target.localId);
		if (known !== undefined) return known;
		const folder = await host.folder(target.localId);
		if (folder !== "unheard") looked.folders.set(target.localId, folder);
		return folder;
	};

	let done = start;
	const progress = (left: Kept["left"]) => ({
		done: Math.min(done, newest),
		total: newest,
		leftKind: left.kind,
		leftEmpty: left.empty,
		leftOlder: left.older,
		leftOutside: left.outside,
		leftUnsafe: left.unsafe,
	});
	/** Sends one batch; "not": this folder or name is not taken. */
	const give = async (
		key: string,
		items: Record<string, unknown>,
		left: Kept["left"],
	): Promise<ImportOutcome | "off" | "not"> => {
		let of: Record<string, unknown> = { name: key.slice(2) };
		if (key.startsWith("p:")) {
			const localId = key.slice(2);
			const folder = await folderOf({
				type: "folder",
				key,
				localId,
				cwd: "",
				root: "",
			});
			if (folder === "unheard") return "again";
			if (folder === "later") {
				notYet.add(key);
				return "not";
			}
			if (!folder || folder === "held") {
				run.held.add(key);
				return "not";
			}
			of = {
				localId,
				...(folder.yesAt === undefined ? {} : { yesAt: folder.yesAt }),
			};
		}
		const reply = await host.post({
			v: 1,
			...of,
			...items,
			progress: progress(left),
		});
		if (reply.why === "wait") return "wait";
		if (reply.why === "rejected") {
			said($, run, REJECTED);
			return "off";
		}
		if (reply.why !== "ok")
			return reply.why === "away" && reply.status !== 404 ? "away" : "off";
		if (reply.data.off === true) return "off";
		if (reply.data.stop !== true) return "ok";
		run.held.add(key);
		return "not";
	};
	const end = (outcome: ImportOutcome | "off"): ImportOutcome => {
		if (outcome !== "off") return outcome;
		run.done = signature(run, projects);
		return "ok";
	};

	for (let piece = 0; piece < PIECES && done < newest; piece++) {
		const ids = Array.from(
			{ length: Math.min(AT_ONCE, newest - done) },
			(_, i) => done + 1 + i,
		);
		const answer = await ask($, port, "/api/observations/batch", { ids });
		if (answer.why === "away") return "ok";
		if (
			answer.why === "shape" ||
			!Array.isArray(answer.data) ||
			!answer.data.every(isObservation)
		)
			return stop();
		const notes = answer.data as ClaudeMemObservation[];
		const unknown = [...new Set(notes.map((o) => o.memory_session_id))].filter(
			(id) => !looked.sessions.has(id),
		);
		if (unknown.length > 0) {
			const sessions = await ask($, port, "/api/sdk-sessions/batch", {
				memorySessionIds: unknown,
			});
			if (sessions.why === "away") return "ok";
			if (sessions.why === "shape" || !Array.isArray(sessions.data))
				return stop();
			for (const id of unknown) looked.sessions.set(id, null);
			for (const entry of sessions.data) {
				const { memory_session_id: of, content_session_id: id } = object(entry);
				if (typeof id !== "string") return stop();
				if (typeof of === "string") looked.sessions.set(of, id);
			}
		}
		const upTo = ids.at(-1) as number;
		const batches = new Map<string, Record<string, unknown>[]>();
		const left = { ...kept.left };
		const folders = { ...kept.folders };
		const names = { ...kept.names };
		let seen = kept.seen;
		const held = new Set<string>();
		for (const o of notes) {
			const session = looked.sessions.get(o.memory_session_id) ?? null;
			const target = await targetOf($, looked, session, o.project);
			if (o.id > kept.counted) {
				seen++;
				if (target?.type === "folder")
					folders[target.localId] = (folders[target.localId] ?? 0) + 1;
				if (target?.type === "name")
					names[target.name] = (names[target.name] ?? 0) + 1;
			}
			if (!target || !targets.includes(target.key)) continue;
			if (waits(target.key) || o.id <= (kept.at[target.key] as number))
				continue;
			const folder = await folderOf(target);
			if (folder === "unheard") return "again";
			if (folder === "later") {
				notYet.add(target.key);
				continue;
			}
			if (folder === "held" || (target.type === "folder" && !folder)) {
				run.held.add(target.key);
				held.add(target.key);
				continue;
			}
			const note = await noteFor(host, o, target, folder, home);
			if ("left" in note) {
				left[note.left as Left]++;
				continue;
			}
			const batch = batches.get(target.key) ?? [];
			batch.push({
				...note,
				hash: o.content_hash,
				...(session === null ? {} : { session }),
			});
			batches.set(target.key, batch);
		}
		done = upTo;
		for (const [key, batch] of batches) {
			const outcome = await give(key, { notes: batch }, left);
			if (outcome === "not") held.add(key);
			else if (outcome !== "ok") return end(outcome);
		}
		Object.assign(kept, {
			counted: Math.max(kept.counted, upTo),
			seen: upTo > kept.counted ? seen : kept.seen,
			folders,
			names,
			left,
		});
		for (const key of targets)
			if (!waits(key) && !held.has(key))
				kept.at[key] = Math.max(kept.at[key] as number, upTo);
		await save();
	}
	if (done < newest) {
		const first = targets.find((key) => !waits(key));
		if (first) {
			// neod hears how far it is also when nothing of this piece was to be sent
			const outcome = await give(first, {}, kept.left);
			if (outcome !== "ok" && outcome !== "not") return end(outcome);
		}
		// with a Yes still to take effect the next turn goes on, not a timer
		return notYet.size > 0 ? "ok" : "more";
	}

	if (wanted) {
		const outcome = await summaries($, {
			host,
			port,
			looked,
			targets,
			kept,
			folderOf,
			give,
			held: run.held,
			notYet,
		});
		if (outcome === "shape") return stop();
		if (outcome !== "ok") return end(outcome);
		const first = targets.find((key) => !waits(key));
		if (first) {
			const told = await give(first, {}, kept.left);
			if (told !== "ok" && told !== "not") return end(told);
		}
		await save();
	}
	const told = await tell(host, run, foundOf(run, kept, projects, newest));
	if (told !== "ok") return told;
	if (notYet.size === 0) run.done = signature(run, projects);
	return "ok";
}

/** The summaries of the folders and names wanted: those newer than what was sent, newest first as claude-mem lists them. */
async function summaries(
	$: Api,
	step: {
		host: ImportHost;
		port: number;
		looked: Looked;
		targets: string[];
		kept: Kept;
		folderOf: (target: NonNullable<Target>) => Promise<Judged | "unheard">;
		give: (
			key: string,
			items: Record<string, unknown>,
			left: Kept["left"],
		) => Promise<ImportOutcome | "off" | "not">;
		held: Set<string>;
		notYet: Set<string>;
	},
): Promise<ImportOutcome | "off" | "shape"> {
	const { host, port, looked, targets, kept, held, notYet } = step;
	const batches = new Map<string, Record<string, unknown>[]>();
	const newest = new Map<string, number>();
	const left = { ...kept.left };
	for (let page = 0; page < PAGES; page++) {
		const answer = await ask(
			$,
			port,
			`/api/summaries?limit=${AT_ONCE}&offset=${page * AT_ONCE}`,
		);
		if (answer.why === "away") return "ok";
		if (answer.why === "shape") return "shape";
		const { items, hasMore } = object(answer.data);
		if (!Array.isArray(items) || !items.every(isSummary)) return "shape";
		for (const s of items as ClaudeMemSummary[]) {
			const target = await targetOf($, looked, s.session_id, s.project);
			if (!target || !targets.includes(target.key)) continue;
			if (held.has(target.key) || notYet.has(target.key)) continue;
			const after = kept.sum[target.key] ?? 0;
			if (s.created_at_epoch <= after) continue;
			const folder = await step.folderOf(target);
			if (folder === "unheard") return "again";
			if (folder === "later") {
				notYet.add(target.key);
				continue;
			}
			if (folder === "held" || (target.type === "folder" && !folder)) {
				held.add(target.key);
				continue;
			}
			newest.set(
				target.key,
				Math.max(newest.get(target.key) ?? 0, s.created_at_epoch),
			);
			const summary = await summaryFor(host, s, target, folder);
			if ("left" in summary) {
				left[summary.left as Left]++;
				continue;
			}
			const batch = batches.get(target.key) ?? [];
			batch.push({
				...summary,
				of: s.session_id,
				created: s.created_at_epoch,
				session: s.session_id,
			});
			batches.set(target.key, batch);
		}
		if (hasMore !== true) break;
	}
	for (const [key, batch] of batches)
		for (let from = 0; from < batch.length; from += AT_ONCE) {
			const outcome = await step.give(
				key,
				{ summaries: batch.slice(from, from + AT_ONCE) },
				left,
			);
			if (outcome === "not") {
				newest.delete(key);
				break;
			}
			if (outcome !== "ok") return outcome;
		}
	for (const [key, at] of newest) kept.sum[key] = at;
	kept.left = left;
	return "ok";
}
