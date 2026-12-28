// Everything that leaves the computer goes through `post` here, and each request is built by one function that names every
// field it sends. The transcript is the queue: a file's cursor moves only after neod confirmed what was before it.

import { changeQueue, DROPPED, look, type Queued, queued } from "./activity.js";
import {
	heardImport,
	type ImportHost,
	type Importing,
	importStep,
	newImporting,
} from "./claude-mem.js";
import { batchCounts, countBatches, counting, heardCounts } from "./counts.js";
import type { Hints } from "./file-hint.js";
import { floorOf, loadPlaces, lookAtPlaces, type Places } from "./folders.js";
import { createGate, cutSecrets, type Scope } from "./gate.js";
import type {
	ActivityRequest,
	AnswerRequest,
	CountRow,
	CountsRequest,
	HelloProject,
	HelloRequest,
	MemoryActivityEvent,
	MemoryAnswer,
	MemoryNoteInput,
	MemoryRow,
	MemorySummaryInput,
	NoteStatusRequest,
	NotesRequest,
	RowsRequest,
} from "./memory.js";
import { prepareRow, splitRow, tildePath, titleOf } from "./memory-rows.js";
import type { ToldDecision } from "./memory-told.js";
import { valueCutter } from "./memory-values.js";
import {
	noteLeft,
	pauseBegins,
	pauseEnds,
	waitingStatus,
} from "./note-status.js";
import {
	changeNotes,
	claimNoter,
	collect,
	dropAllNotes,
	forgetRows,
	forgetSessions,
	heardSkips,
	mayNote,
	type Noting,
	newNoting,
	noteKeys,
	older,
	partsOf,
	readMark,
	readNotes,
	type StoredNote,
	type StoredNotes,
	switchedOn,
	uncovered,
	unsentNotes,
	writeMark,
} from "./note-store.js";
import {
	type LogFile,
	logFiles,
	readLines,
	readRange,
	readSegments,
} from "./rows.js";
import {
	type Look,
	lookAround,
	type Remembered,
	secretsNear,
	type Tree,
	treeNear,
	worktreeOf,
} from "./scan.js";
import {
	type Api,
	type Config,
	type Cursor,
	claim,
	commitFloor,
	cursorKey,
	homesOf,
	inside,
	installationId,
	isHeld,
	loadProjects,
	MONTHS,
	mayLeave,
	normalPath,
	type Project,
	type Projects,
	parentOf,
	realPathOf,
	release,
	updateProjects,
	type Went,
} from "./state.js";
import type { Told } from "./summary.js";

const ROWS_MAX = 500;
/** Below neod's 2 MiB, with room for the rest of the request. */
const BYTES_MAX = 1_900_000;
const FOLDERS_MAX = 500;
const TIMEOUT_MS = 10_000;
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000];
/** neod's "later" without a time, and the longest wait taken from it at once. */
const LATER_S = 60;
const LATER_MAX_S = 86_400;
/** Between two pieces of an import. */
const IMPORT_PAUSE_MS = 5_000;
const ROW_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const KINDS = ["message", "answer", "command", "change", "read"];

/** What one Claude Code process knows while it runs. */
export interface Runtime {
	config: Config;
	owner: string;
	/** When this session started: rows before are "older". */
	started: number;
	running: boolean;
	again: boolean;
	/** Settles when the sending that runs now is over. */
	flushed?: Promise<void>;
	failures: number;
	/** Whether a person is at the prompt: only then is anything asked, recorded or noted. */
	interactive: boolean;
	/** An app draws the session (the desktop app, say), whoever is or is not at a prompt of a terminal. */
	app: boolean;
	/** Without either: what the session's start left of the wait for neod, in ms. */
	waitLeft: number;
	/** What neod said after the start had given up waiting, for the first prompt. */
	ahead?: { localId: string; told: Told; at: number };
	/** How many file lines each loop has had, by the subagent's id ("" for the main one). */
	fileLines: Map<string, number>;
	/** By folder, what neod last said the developer decided. */
	decided: Map<string, ToldDecision[]>;
	/** This neod has no timeline yet: nothing more of it is sent by this process. */
	activityMissing?: boolean;
	/** The session's estimated cost as last read (`spent`). */
	spent?: number;
	/** neod refused the token: nothing more in this process. */
	refused: boolean;
	/** neod said "later": nothing is asked of it before this time. */
	holdUntil: number;
	/** What is kept of sessions that are gone was looked for. */
	swept?: boolean;
	asking: boolean;
	booted: boolean;
	/** The project of the folder this session works in. */
	open?: string;
	/** Another one a memory tool was last called in. */
	worked?: string;
	/** The folders this session was found to run in. */
	here: Set<string>;
	/** The turn that is going on. */
	turn?: string;
	/** The answers as neod last gave them. */
	server: Map<string, HelloProject>;
	/** The last prompt a person typed at this terminal; what a quote is checked against. */
	typed?: string;
	/** When they typed it. */
	typedAt?: number;
	/** The summary was asked for. */
	told: boolean;
	/** The id neod gave the folder's project. */
	project?: { localId: string; id: string };
	/** The memory tools while they are on the session's list. */
	tools?: Promise<{ dispose: () => Promise<void> }>[];
	/** Whether they are all of them, or those that read alone. */
	allTools?: boolean;
	/** Where the files of secrets of other places are (their paths, never what they hold), and when that was looked up. */
	near: Map<string, { at: number; tree: Promise<Tree> }>;
	/** Where things are in large projects. */
	trees: Remembered;
	/** Projects whose owner was told that a `.env` cannot be read. */
	warned: Set<string>;
	/** The running notes of this process. */
	noting: Noting;
	/** The import from claude-mem, as this process knows it. */
	importing: Importing;
	/** neod was asked once more for a folder of the import. */
	asked?: boolean;
	timer?: { cancel: () => void };
	/** The notes of files, for what goes beside one that Claude reads. */
	hints?: Hints;
}

export const newRuntime = (config: Config): Runtime => ({
	config,
	owner: Math.random().toString(36).slice(2),
	started: 0,
	running: false,
	again: false,
	failures: 0,
	refused: false,
	interactive: false,
	app: false,
	waitLeft: 0,
	fileLines: new Map(),
	decided: new Map(),
	holdUntil: 0,
	asking: false,
	booted: false,
	here: new Set(),
	server: new Map(),
	told: false,
	near: new Map(),
	trees: new Map(),
	warned: new Set(),
	noting: newNoting(),
	importing: newImporting(),
});

// ------------------------------------------------------------------------------------------------------------- requests

const helloRequest = (
	folders: readonly {
		localId: string;
		name: string;
		tooLarge?: boolean;
		waits?: boolean;
	}[],
	installation: string | undefined,
	holds: NonNullable<HelloRequest["holds"]>,
): HelloRequest => ({
	v: 1,
	...(installation ? { installation } : {}),
	...(holds.length > 0 ? { holds } : {}),
	folders: folders
		.slice(0, FOLDERS_MAX)
		.map(({ localId, name, tooLarge, waits }) => ({
			localId,
			name,
			...(tooLarge ? { tooLarge: true as const } : {}),
			...(waits ? { waits: true as const } : {}),
		})),
});

/**
 * The No and "Only facts" remembered here, said again: of the folders named, and all of them to a new connection, so that
 * they hold after neod was restored or this computer was connected anew. A folder answered No is otherwise never named:
 * only its random id goes.
 */
function holdsOf(
	projects: Projects,
	named: readonly Project[],
	all: boolean,
	now: number,
): NonNullable<HelloRequest["holds"]> {
	const ids = new Set(named.map((p) => p.localId));
	return Object.values(projects)
		.flatMap(({ localId, answer, closed }) =>
			closed && answer !== "yes" && (all || ids.has(localId))
				? [{ localId, ...closed }]
				: [],
		)
		.sort((a, b) => b.at - a.at)
		.slice(0, FOLDERS_MAX)
		.map(({ localId, answer, revision, at }) => ({
			localId,
			answer,
			revision,
			age: Math.max(0, Math.round(now - at)),
		}));
}

/** Which connection this is, as a number made of its address and token (FNV-1a): the token is not kept a second time. */
function connectionOf({ base, token }: Config): string {
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(`${base}\n${token}`))
		hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
	return hash.toString(16);
}

/**
 * One bad row makes neod refuse the whole delivery, so a row it would not take is left out here; and only these fields of a
 * row are sent.
 */
export function sendable(row: MemoryRow): boolean {
	const text = (value: unknown, max: number) =>
		typeof value === "string" && value.length <= max;
	return (
		ROW_ID.test(row.uuid) &&
		Number.isSafeInteger(row.at) &&
		row.at >= 0 &&
		KINDS.includes(row.kind) &&
		text(row.text, 64_000) &&
		(row.kind === "read" ? row.output === undefined : row.text !== "") &&
		(row.output === undefined || text(row.output, 64_000)) &&
		(row.outputLeftOut === undefined ||
			(row.outputLeftOut === true && row.kind === "command")) &&
		(row.file === undefined || (text(row.file, 4096) && row.file !== "")) &&
		(row.lane === undefined || (text(row.lane, 100) && row.lane !== "")) &&
		(row.typed === undefined || row.typed === true)
	);
}

const rowOf = (row: MemoryRow): MemoryRow => ({
	uuid: row.uuid,
	at: row.at,
	kind: row.kind,
	text: row.text,
	...(row.output === undefined ? {} : { output: row.output }),
	...(row.outputLeftOut ? { outputLeftOut: true } : {}),
	...(row.file === undefined ? {} : { file: row.file }),
	...(row.cut ? { cut: true } : {}),
	...(row.lane === undefined ? {} : { lane: row.lane }),
	...(row.typed ? { typed: true } : {}),
});

const tells = (answer: MemoryAnswer | null) =>
	answer === "yes" || answer === "facts";

/** The repository and the folder go with a Yes or "Only facts" only. */
function answerRequest(project: Project, answer: MemoryAnswer): AnswerRequest {
	const { localId, name, repository, folder } = project;
	// a Yes given here and not yet asked about older sessions means "from now on", whatever neod still has from before
	// "Only facts" has no older sessions: it starts when neod takes it
	const older =
		answer !== "yes"
			? null
			: (project.older ?? (project.pending ? false : null));
	return {
		v: 1,
		localId,
		name,
		answer,
		...(older === null ? {} : { older }),
		...(tells(answer) && repository ? { repository } : {}),
		...(tells(answer) && folder ? { folder } : {}),
	};
}

declare const granted: unique symbol;
/** That rows of a folder may be sent: had only from `grantOf`. */
export interface Grant {
	readonly localId: string;
	/** `facts`: neod keeps nothing but facts of what is sent. */
	readonly store: "keep" | "facts";
	readonly yesAt?: number;
	readonly [granted]: true;
}

/**
 * A Yes given or taken here, in effect (not just chosen), and the same Yes in neod's last answer; or "Only facts" the same
 * way, while neod says that it takes it. Either side's anything else stops the sending.
 */
export function grantOf(
	project: Project | undefined,
	server: HelloProject | undefined,
	now: number,
): Grant | null {
	if (!project || server?.heldBack || !tellsNow(project, server, now))
		return null;
	const granting = (store: Grant["store"]) =>
		({ localId: project.localId, store, yesAt: project.yesAt }) as Grant;
	if (project.answer === "yes") return granting("keep");
	return project.taking && server?.take ? granting("facts") : null;
}

/**
 * Whether a Yes or "Only facts" is in effect here (not just chosen) and neod's last answer says the same. Not while a No
 * of the computer or a block holds it back: then nothing of the project is handed over at all.
 */
export function tellsNow(
	project: Project,
	server: HelloProject | undefined,
	now: number,
): boolean {
	const held = server?.heldBack?.answer;
	return (
		held !== "no" &&
		held !== "blocked" &&
		!project.pending &&
		!isHeld(project, now) &&
		tells(project.answer) &&
		server?.answer === project.answer
	);
}

const rowsRequest = (
	grant: Grant,
	session: string,
	title: string | undefined,
	rows: MemoryRow[],
	waiting: number | undefined,
): RowsRequest => ({
	v: 1,
	localId: grant.localId,
	session,
	...(title ? { title } : {}),
	...(grant.yesAt === undefined ? {} : { yesAt: grant.yesAt }),
	rows: rows.filter(sendable).map(rowOf),
	...(waiting === undefined ? {} : { waiting }),
});

export type Reply =
	| { why: "ok"; data: Record<string, unknown> }
	| {
			why: "refused" | "away" | "wait" | "rejected" | "blocked";
			status?: number;
	  };

function retryAfter(body: string): number {
	let seconds: unknown;
	try {
		seconds = (JSON.parse(body) as { retryAfter?: unknown }).retryAfter;
	} catch {
		// not neod's words
	}
	return typeof seconds === "number" && seconds > 0
		? Math.min(seconds, LATER_MAX_S)
		: LATER_S;
}

/** Once per process, and when `/neo-memory` is typed: what happens now and the two ways on. */
export const REFUSED =
	"neod refused this computer, so nothing is sent. Connect this computer again with a new command from neod’s Memory app (Computers, Add a computer), or remove the plugin: claude plugin marketplace remove neo-os";

/** The one way out. */
export async function post(
	$: Api,
	rt: Runtime,
	path:
		| "hello"
		| "answer"
		| "rows"
		| "summary"
		| "remember"
		| "mcp"
		| "activity"
		| "counts"
		| "notes"
		| "note-status"
		| "import"
		| "list"
		| "leave",
	body:
		| HelloRequest
		| AnswerRequest
		| RowsRequest
		| ActivityRequest
		| CountsRequest
		| NotesRequest
		| NoteStatusRequest
		| Record<string, unknown>,
): Promise<Reply> {
	if (rt.refused || !(await mayLeave($))) return { why: "blocked" };
	if ((await $.clock.now()) < rt.holdUntil) return { why: "wait" };
	let reply: { status: number; text: string };
	try {
		reply = await $.http.fetch(`${rt.config.base}/api/memory/device/${path}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${rt.config.token}`,
				"content-type": "application/json",
				...(path === "mcp"
					? { accept: "application/json, text/event-stream" }
					: {}),
			},
			body: JSON.stringify(body),
			redirect: "manual",
			timeoutMs: TIMEOUT_MS,
		});
	} catch {
		return { why: "away" };
	}
	if (reply.status === 401 || reply.status === 403) {
		if (!rt.refused) $.ui.toast(REFUSED);
		rt.refused = true;
		return { why: "refused" };
	}
	if (reply.status === 429 || reply.status === 503) {
		rt.holdUntil = (await $.clock.now()) + retryAfter(reply.text) * 1000;
		return { why: "wait" };
	}
	if ([400, 413, 415, 422].includes(reply.status)) return { why: "rejected" };
	if (reply.status < 200 || reply.status >= 300)
		return { why: "away", status: reply.status };
	try {
		const data: unknown = JSON.parse(reply.text);
		if (data !== null && typeof data === "object")
			return { why: "ok", data: data as Record<string, unknown> };
	} catch {
		// not neod
	}
	return { why: "away" };
}

// ----------------------------------------------------------------------------------------------------------------- answers

function heard(raw: unknown): HelloProject | null {
	const p = (raw ?? {}) as Partial<HelloProject>;
	return typeof p.localId === "string" &&
		typeof p.revision === "number" &&
		typeof p.now === "number" &&
		(p.answer === null ||
			["yes", "facts", "no", "later"].includes(p.answer as string))
		? {
				localId: p.localId,
				answer: p.answer as MemoryAnswer | null,
				older: typeof p.older === "boolean" ? p.older : null,
				revision: p.revision,
				...(p.take === true ? { take: true } : {}),
				now: p.now,
				...(typeof p.yesAt === "number" ? { yesAt: p.yesAt } : {}),
				...heldIn(p.heldBack),
				...(p.saidNo === true ? { saidNo: true } : {}),
			}
		: null;
}

/** What a reply says holds this connection back: what the computer said over another one. */
function heldIn(raw: unknown): Pick<HelloProject, "heldBack"> {
	const held = (raw ?? {}) as { answer?: unknown; at?: unknown };
	if (held.answer === "blocked") return { heldBack: { answer: held.answer } };
	return (held.answer === "no" || held.answer === "facts") &&
		typeof held.at === "number"
		? { heldBack: { answer: held.answer, at: held.at } }
		: {};
}

/** Why neod holds a project back, and where the owner changes that. */
function heldWords(held: NonNullable<HelloProject["heldBack"]>): string[] {
	if (held.answer === "blocked")
		return [
			"a project of this computer is under No on all computers",
			"until you lift that in neod: Memory, Projects",
		];
	const day = new Date(held.at ?? 0);
	const said = held.answer === "no" ? "No" : "Only facts";
	return [
		`this computer said ${said} on ${day.getDate()} ${MONTHS[day.getMonth()]} over another connection`,
		"until you confirm in neod: Memory, Computers",
	];
}

/** How long it is before neod is asked again while it holds a project back and nothing else happens. */
const HELD_ASK_MS = 15 * 60_000;

/** A delivery was refused because the project is held back: nothing more of it goes, and nothing here changes. */
async function holdBack(
	$: Api,
	rt: Runtime,
	localId: string,
	heldBack: NonNullable<HelloProject["heldBack"]>,
): Promise<void> {
	const server = rt.server.get(localId);
	if (server) rt.server.set(localId, { ...server, heldBack });
	await tellHeld($, rt);
	await later($, rt, HELD_ASK_MS);
}

/**
 * Says once that neod holds a project back and where that is decided. It is not an answer the person gave here: the answer
 * stays, and nothing of it is remembered or said to neod again.
 */
async function tellHeld($: Api, rt: Runtime): Promise<void> {
	// nothing is written where there is nothing to say or to forget
	const due = Object.values(await loadProjects($)).some((project) => {
		const server = rt.server.get(project.localId);
		return server && !server.heldBack !== !project.heldTold;
	});
	if (!due) return;
	const lines: string[] = [];
	await updateProjects($, (all) => {
		lines.length = 0;
		for (const project of Object.values(all)) {
			const server = rt.server.get(project.localId);
			if (!server) continue;
			const held = server.heldBack;
			if (!held || !tells(project.answer)) delete project.heldTold;
			else if (!project.heldTold && rt.interactive) {
				project.heldTold = true;
				const [why, until] = heldWords(held);
				lines.push(
					`neod memory: neod holds ${project.name} back, because ${why}. No conversation of it is sent and no notes are written ${until}.`,
				);
			}
		}
	});
	for (const line of lines) $.ui.log(line);
}

/**
 * Takes over an answer neod has, given in the app or by this computer. Whether older sessions are wanted is asked and answered
 * here only: neod's `older` is never taken for a wish.
 */
function adopt(project: Project, server: HelloProject, now: number): void {
	const answer = server.answer as MemoryAnswer;
	if (answer !== project.answer) {
		project.answer = answer;
		project.answeredAt = now;
		project.older = null;
		delete project.taking;
		delete project.yesAt;
		// without neod's time for it, a Yes starts now
		if (answer === "yes" && server.yesAt === undefined) {
			project.since = Math.max(project.since, now);
			project.saidAt = now;
		}
	}
	if (answer !== "yes") {
		// what lets less leave, decided in the app, ends the minute; a Yes there does not shorten it
		delete project.held;
		project.older = null;
	}
	if (!tells(answer)) delete project.yesAt;
}

/**
 * neod's Yes or "Only facts" is another one than this computer goes by: in between there may have been none, so nothing written before it is
 * sent. Its start is read from neod's clock by the distance of the two clocks then or now, whichever gives the later time, and
 * lies between the last time neod was heard and now. Where neod was never heard before, it starts now.
 */
function restart(project: Project, server: HelloProject, now: number): void {
	const { heard } = project;
	const from =
		heard && server.yesAt !== undefined
			? Math.min(
					now,
					Math.max(
						heard.at,
						server.yesAt + Math.max(heard.offset, now - server.now),
					),
				)
			: now;
	project.since = Math.max(project.since, from);
	project.saidAt = from;
	project.yesAt = server.yesAt;
	project.older = null;
}

/**
 * The first time neod takes an "Only facts" folder, its rows count from then on: nothing written before goes, and there is no
 * question about older sessions.
 */
async function startTaking($: Api, rt: Runtime): Promise<void> {
	const now = await $.clock.now();
	const starts = (project: Project) =>
		project.answer === "facts" &&
		!project.taking &&
		!project.pending &&
		!isHeld(project, now) &&
		rt.server.get(project.localId)?.take === true;
	if (!Object.values(await loadProjects($)).some(starts)) return;
	await updateProjects($, (all) => {
		for (const project of Object.values(all))
			if (starts(project)) {
				project.since = now;
				project.taking = true;
				project.older = null;
			}
	});
}

/** Whether a file has something neod has not had. */
const unsent = (
	cursor: Cursor | undefined,
	file: LogFile,
	since: number,
): boolean =>
	cursor
		? cursor.at !== file.size
		: file.size > 0 && (file.current || file.mtimeMs >= since);

/** The transcripts of a project: those in its own folders, and those of sessions that came to it from another project. */
async function filesOf(
	$: Api,
	project: Project,
	current: string,
): Promise<LogFile[]> {
	const files: LogFile[] = [];
	for (const dir of project.dirs)
		files.push(...(await logFiles($, dir, current)));
	const guests = new Set(project.guests ?? []);
	for (const dir of new Set([...guests].map(folderOfSession)))
		if (!project.dirs.includes(dir))
			for (const file of await logFiles($, dir, current))
				if (guests.has(file.path)) files.push(file);
	return files;
}

/** The folder of transcripts a file belongs to; a helper's file lies two folders below it. */
const folderOfSession = (path: string): string =>
	parentOf(path).endsWith("/subagents")
		? parentOf(parentOf(parentOf(path)))
		: parentOf(path);

/** How many messages from before these times wait in these folders: a new record there does not send them. */
export async function countWaiting(
	$: Api,
	projects: Projects,
	floors: ReadonlyMap<string, number>,
): Promise<number> {
	let count = 0;
	const places = await loadPlaces($);
	const all = Object.values(projects);
	const current = await $.session.id();
	for (const project of all) {
		const roots = project.roots.filter((root) => floors.has(root));
		if (project.answer !== "yes" || roots.length === 0) continue;
		const isOthers = (cwd: string, root: string) =>
			all.some(
				(p) =>
					p !== project &&
					p.roots.some(
						(r) => !floors.has(r) && inside(r, root) && inside(cwd, r),
					),
			);
		const waits = ({ row }: { row: Record<string, unknown> | null }) => {
			const cwd = row?.cwd;
			if (typeof cwd !== "string") return false;
			const at = Date.parse(String(row?.timestamp));
			return (
				at >= Math.max(project.since, floorOf(places, cwd)) &&
				roots.some(
					(root) =>
						inside(cwd, root) &&
						at < (floors.get(root) as number) &&
						!isOthers(cwd, root),
				)
			);
		};
		for (const file of await filesOf($, project, current)) {
			const key = cursorKey(project.localId, file.path);
			const cursor = (await $.store.get(key)) as Cursor | undefined;
			if (!unsent(cursor, file, project.since)) continue;
			let at = cursor && cursor.at <= file.size ? cursor.at : 0;
			while (at < file.size) {
				const { lines, length } = await readLines($, file, at);
				for (const line of lines)
					if (waits(line))
						count += splitRow(line.row).filter(
							(part) => prepareRow(part) !== null,
						).length;
				const end = lines.at(-1)?.end ?? at;
				// half a line at the end, or one too long to be read at all
				if (end === at && at + length >= file.size) break;
				at = end === at ? at + length : end;
			}
		}
	}
	return count;
}

async function hasWaiting($: Api, project: Project): Promise<boolean> {
	for (const file of await filesOf($, project, await $.session.id())) {
		const key = cursorKey(project.localId, file.path);
		const cursor = (await $.store.get(key)) as Cursor | undefined;
		if (unsent(cursor, file, project.since)) return true;
	}
	return false;
}

/** A folder answered No that neod has the No of: it is named no more, neither by its name nor by its id. */
const silent = (project: Project): boolean =>
	project.answer === "no" && !project.pending;

/**
 * The folders neod is told of: the one that is open (not one only a script was started in), those with a Yes and something
 * left to send, and those with a No neod has not confirmed. No other name leaves the computer.
 */
async function named($: Api, rt: Runtime): Promise<Project[]> {
	const now = await $.clock.now();
	const all = Object.values(await loadProjects($)).sort(
		(a, b) =>
			Number(b.localId === rt.open) - Number(a.localId === rt.open) ||
			b.used - a.used,
	);
	const approved = (p: Project) => tells(p.answer) && !isHeld(p, now);
	// folders with something noted about their work: asked about before any of it goes
	const noted = new Set(
		rt.activityMissing ? [] : (await queued($)).map((item) => item.localId),
	);
	// and those with a note or a summary that waits, to be written or to be sent
	for (const key of await noteKeys($)) {
		const entry = await readNotes($, key);
		if (entry && (unsentNotes(entry) || uncovered(entry)))
			noted.add(entry.localId);
	}
	for (const [key, rows] of rt.noting.rows)
		if (rows.length > 0) noted.add(partsOf(key).localId);
	const list: Project[] = [];
	for (const project of all)
		if (
			!silent(project) &&
			((project.localId === rt.open && !project.quiet) ||
				// the folder a tool is called from: neod is asked what stands for it
				(project.localId === rt.worked && approved(project)) ||
				(project.pending && project.answer === "no") ||
				// a Yes or "only facts" neod has not taken yet, also where nothing of it waits to be sent
				(approved(project) && project.pending) ||
				// told that something waits, which is over
				(project.toldWaits && !project.waits) ||
				(approved(project) &&
					(project.tooLarge !== project.toldLarge ||
						project.waits !== project.toldWaits ||
						noted.has(project.localId) ||
						// the import asks about each folder answered Yes
						(rt.importing.wanted !== null && project.answer === "yes"))) ||
				(approved(project) && (await hasWaiting($, project))) ||
				(approved(project) && (await hasOwnToRead($, rt, project))))
		)
			list.push(project);
	return list.slice(0, FOLDERS_MAX);
}

/**
 * Whether this computer writes running notes, as neod says it now: `forMs`, how long it has, or null. Once it does not,
 * what waits is dropped.
 */
async function heardNotes(
	$: Api,
	rt: Runtime,
	forMs: number | null,
	takes: { replaces?: boolean; quotes?: boolean } = {},
): Promise<void> {
	rt.noting.on = forMs !== null;
	rt.noting.replaces = forMs !== null && takes.replaces === true;
	rt.noting.quotes = forMs !== null && takes.quotes === true;
	if (forMs !== null)
		return switchedOn(rt.noting, (await $.clock.now()) - forMs);
	forgetRows(rt.noting);
	await dropAllNotes($);
	// nothing is paused where nothing is written
	await pauseEnds($);
}

/** The pauses and the numbers of the calls, after the notes; what neod has is forgotten. */
async function sendNoteStatus($: Api, rt: Runtime): Promise<Reply["why"]> {
	const waiting = await waitingStatus($);
	if (!waiting) return "ok";
	const reply = await post($, rt, "note-status", waiting.request);
	// a neod that does not know it (404) gets none of it
	const taken =
		reply.why === "ok" ||
		reply.why === "rejected" ||
		(reply.why === "away" && reply.status === 404);
	if (!taken) return reply.why;
	await waiting.sent();
	return "ok";
}

/** Tells neod the folders and takes over its answers; then gives it those it has not had. */
export async function sync($: Api, rt: Runtime): Promise<Reply["why"]> {
	const list = await named($, rt);
	const all = await loadProjects($);
	const open = rt.open ? all[rt.open] : undefined;
	const connection = connectionOf(rt.config);
	const fresh = (await $.store.get("connection")) !== connection;
	const asked = await $.clock.now();
	const holds = holdsOf(all, list, fresh, asked);
	// only what neod answers now counts as its word. In a folder answered No nothing is named, and still something is to be
	// heard: whether neod counts, and an answer changed there.
	if (list.length === 0 && holds.length === 0 && !(open && silent(open))) {
		rt.server = new Map();
		return "ok";
	}
	const reply = await post(
		$,
		rt,
		"hello",
		helloRequest(list, await installationId($), holds),
	);
	if (reply.why !== "ok") return reply.why;
	if (fresh) await $.store.set("connection", connection);
	await heardCounts($, reply.data.countNo === true);
	heardImport(rt.importing, reply.data.claudeMem, reply.data.claudeMemNames);
	const { runningNotes, notesFor } = reply.data;
	// without the moment nothing tells an older conversation apart: nothing is noted then
	await heardNotes(
		$,
		rt,
		runningNotes === true && typeof notesFor === "number" ? notesFor : null,
		{
			replaces: reply.data.noteFields === 2,
			quotes: reply.data.noteQuotes === true,
		},
	);
	const answersIn = (value: unknown): HelloProject[] =>
		(Array.isArray(value) ? value : [])
			.map(heard)
			.filter((p): p is HelloProject => p !== null);
	rt.server = new Map(
		answersIn(reply.data.projects).map((p) => [p.localId, p]),
	);
	// what neod takes from and was not named: it counts only for a folder that is silent here
	const here = await loadProjects($);
	for (const other of answersIn(reply.data.others)) {
		const project = here[other.localId];
		if (project && silent(project)) rt.server.set(other.localId, other);
	}
	const now = await $.clock.now();
	const projects = await updateProjects($, (all) => {
		for (const project of Object.values(all)) {
			const server = rt.server.get(project.localId);
			if (!server) continue;
			if (server.revision > project.revision) {
				// a No given here and not yet told wins over anything else
				const keep = project.pending && project.answer === "no";
				if (server.answer !== null && !(keep && server.answer !== "no")) {
					adopt(project, server, now);
					project.pending = false;
				}
				project.revision = server.revision;
			} else if (
				server.answer === null &&
				!project.pending &&
				tells(project.answer)
			) {
				// neod no longer knows the answer: ask again
				project.answer = "later";
				project.older = null;
				delete project.taking;
				project.described = false;
				project.revision = server.revision;
				delete project.held;
				delete project.yesAt;
			}
			// whatever the counter says: a restored database counts from a lower number
			if (
				tells(server.answer) &&
				server.yesAt !== undefined &&
				project.answer === server.answer &&
				!project.pending &&
				server.yesAt !== project.yesAt
			)
				restart(project, server, now);
			if (server.saidNo) project.wasNo = true;
			project.heard = { at: asked, offset: now - server.now };
			const told = list.find((p) => p.localId === project.localId);
			project.toldLarge = told?.tooLarge;
			project.toldWaits = told?.waits;
		}
	});
	await tellHeld($, rt);
	for (const project of Object.values(projects)) {
		const answer = project.answer;
		const server = rt.server.get(project.localId);
		const undescribed =
			tells(answer) && !project.described && server?.answer === answer;
		if (!server || !answer || !(project.pending || undescribed)) continue;
		// just chosen and still to be undone: not told yet
		if (isHeld(project, await $.clock.now())) continue;
		const sent = await post($, rt, "answer", answerRequest(project, answer));
		const received = await $.clock.now();
		if (sent.why === "rejected") continue;
		if (sent.why !== "ok") return sent.why;
		const stored = heard(sent.data);
		if (!stored) continue;
		rt.server.set(stored.localId, stored);
		await updateProjects($, (all) => {
			const mine = all[project.localId];
			// changed again while the request was under way: that is told next time
			if (!mine || mine.answer !== answer || mine.older !== project.older)
				return;
			mine.pending = false;
			mine.described = tells(answer);
			mine.revision = stored.revision;
			if (stored.saidNo) mine.wasNo = true;
			if (
				tells(stored.answer) &&
				stored.answer === answer &&
				stored.yesAt !== undefined
			) {
				// the Yes just given here, or one neod has had all along; another than the one gone by started meanwhile
				if (mine.yesAt === undefined) mine.yesAt = stored.yesAt;
				else if (mine.yesAt !== stored.yesAt) restart(mine, stored, received);
			}
			// neod may make the answer narrower (a project blocked for all computers), never wider
			if (
				stored.answer !== null &&
				stored.answer !== "yes" &&
				stored.answer !== answer
			) {
				mine.answer = stored.answer;
				mine.older = null;
				delete mine.yesAt;
			}
		});
	}
	await startTaking($, rt);
	return "ok";
}

// ------------------------------------------------------------------------------------------------------------------- rows

const TAIL = 4096;
const TAIL_MAX = 1_048_576;

const LAST_ID =
	/"uuid":"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/g;

/**
 * What tells a file that was written anew: the id of the last row before `at`, and how far before it stands. An id and a
 * number only: no piece of what was said is kept, which could hold a secret.
 */
async function tailOf($: Api, path: string, at: number): Promise<string> {
	for (let size = TAIL; at > 0; size *= 4) {
		const length = Math.min(size, at);
		const text = new TextDecoder().decode(
			await readRange($, path, at - length, length),
		);
		const last = [...text.matchAll(LAST_ID)].at(-1);
		if (last) return `${length - last.index}:${last[1]}`;
		if (length === at || size >= TAIL_MAX) return `${at}:`;
	}
	return "";
}

type Outcome =
	| "ok"
	| "stop"
	| "away"
	| "wait"
	| "rejected"
	| "blocked"
	| "refused"
	/** A `.env` of the project cannot be read: its rows wait until it can. */
	| "held";

async function deliver(
	$: Api,
	rt: Runtime,
	localId: string,
	file: LogFile,
	title: string | undefined,
	rows: MemoryRow[],
	waiting: number | undefined,
): Promise<Outcome> {
	if (!(await claim($, rt.owner))) return "blocked";
	// the answer as it stands now, not as it stood when the rows were read
	const grant = grantOf(
		(await loadProjects($))[localId],
		rt.server.get(localId),
		await $.clock.now(),
	);
	if (!grant) return "stop";
	const reply = await post(
		$,
		rt,
		"rows",
		rowsRequest(grant, file.session, title, rows, waiting),
	);
	if (reply.why !== "ok") return reply.why;
	if (reply.data.stop === true) {
		const { heldBack } = heldIn(reply.data.heldBack);
		// held back is no answer of this computer: the Yes here stays
		if (heldBack) {
			await holdBack($, rt, localId, heldBack);
			return "stop";
		}
		const answer = (reply.data.answer ?? null) as MemoryAnswer | null;
		rt.server.set(localId, {
			localId,
			// a stop is a stop, whatever it names
			answer: answer === "yes" ? null : answer,
			older: null,
			revision: rt.server.get(localId)?.revision ?? 0,
			now: rt.server.get(localId)?.now ?? 0,
		});
		await updateProjects($, (all) => {
			const project = all[localId];
			// an answer chosen here while the delivery was under way stays
			if (project?.answer !== "yes") return;
			project.answer = answer ?? "later";
			project.older = null;
			delete project.taking;
			project.pending = false;
			delete project.held;
			delete project.yesAt;
		});
		return "stop";
	}
	return typeof reply.data.stored === "number" ? "ok" : "away";
}

/**
 * A delivery neod cannot read is halved until the row it cannot take is alone, and only that one is passed over. An empty
 * delivery tells whether it is the row at all: where neod refuses that too, nothing is passed over.
 */
async function deliverReadable(
	$: Api,
	rt: Runtime,
	localId: string,
	file: LogFile,
	title: string | undefined,
	rows: MemoryRow[],
	waiting: number | undefined,
): Promise<Outcome> {
	const send = (part: MemoryRow[], left: number | undefined) =>
		deliver($, rt, localId, file, title, part, left);
	const outcome = await send(rows, waiting);
	if (outcome !== "rejected") return outcome;
	if (rows.length < 2) return send([], waiting);
	const half = Math.ceil(rows.length / 2);
	for (const part of [rows.slice(0, half), rows.slice(half)]) {
		const done = await deliverReadable(
			$,
			rt,
			localId,
			file,
			title,
			part,
			undefined,
		);
		if (done !== "ok") return done;
	}
	return "ok";
}

/** The system's temporary folders as the environment names them; one that holds the home folder is none. */
async function tempsOf($: Api, homes: readonly string[]): Promise<string[]> {
	const out = new Set<string>();
	// (each by its name: Claude Code loads no mod that reads a variable it cannot list)
	const named = [
		await $.env.get("TMPDIR"),
		await $.env.get("TEMP"),
		await $.env.get("TMP"),
	];
	for (const folder of named) {
		const value = folder?.replace(/[\\/]+$/, "");
		if (!value || !/^(?:\/|[A-Za-z]:)[^\r\n]{1,}$/.test(value)) continue;
		// a folder that holds the home folder, or lies in it, is where people keep their own things
		for (const path of [value, await realPathOf($, value)])
			if (!homes.some((home) => inside(home, path) || inside(path, home)))
				out.add(path);
	}
	return [...out];
}

/** For how long what is known of the files of secrets counts: they are read anew for every sending, and within a long one. */
const LOOK_MS = 15_000;
/** The same for where such files are in other places. */
const NEAR_MS = 600_000;
/** How many other projects are looked at, those used last first. */
const NEAR_MAX = 20;

/** What is known of one project for a sending: it is in memory only, for as long as that takes. */
interface Known {
	at: number;
	/** The project's folders that still are what the answer was given for. */
	roots: string[];
	/** Those where surely another project stands: nothing written there is this one's. */
	lost: string[];
	/** Those that are gone, empty or in doubt: what was written there waits. */
	held: Map<string, "gone" | "doubt">;
	stood: Places;
	/** What cannot be read of them, so that nobody can say which they are. */
	unclear?: string;
	look: Look;
	/** One for the project's own files of secrets, one for each other place. */
	cutters: ((text: string) => string)[];
	places: Set<string>;
}

const lastName = (path: string) => path.split("/").at(-1) ?? "";

/** Cuts what the files of secrets of another place hold too. */
async function cutNear(
	$: Api,
	rt: Runtime,
	known: Pick<Known, "cutters" | "places">,
	folder: string,
	names: readonly string[],
): Promise<void> {
	if (known.places.has(folder)) return;
	known.places.add(folder);
	const now = await $.clock.now();
	let near = rt.near.get(folder);
	if (!near || now - near.at > NEAR_MS) {
		near = { at: now, tree: treeNear($, folder) };
		rt.near.set(folder, near);
	}
	const texts = await secretsNear($, await near.tree);
	if (texts.length > 0)
		known.cutters.push(valueCutter(texts, [...names, lastName(folder)]));
}

async function knownOf(
	$: Api,
	rt: Runtime,
	project: Project,
	projects: Projects,
): Promise<Known> {
	const at = await $.clock.now();
	const { roots, lost, held, unclear } = await rootsNow($, rt, project);
	const look = await lookAround($, roots, rt.trees);
	const names = namesOf(project);
	const known: Known = {
		at,
		roots,
		lost,
		held,
		stood: await loadPlaces($),
		...(unclear === undefined ? {} : { unclear }),
		look,
		cutters: [valueCutter(look.texts, names)],
		places: new Set(roots),
	};
	// a conversation may quote what another project of this computer keeps secret
	const others = Object.values(projects)
		.filter((p) => p.localId !== project.localId && p.roots.length > 0)
		.sort((a, b) => b.used - a.used)
		.slice(0, NEAR_MAX);
	for (const other of others)
		await cutNear($, rt, known, other.roots[0] as string, names);
	for (const root of [...lost, ...held.keys()])
		await cutNear($, rt, known, root, names);
	return known;
}

/**
 * What the gate judges a project by, the same for its rows and for what is imported of it. `reached`: told of a folder
 * outside the project that a row reached.
 */
async function scopeOf(
	$: Api,
	known: Known,
	project: Project,
	projects: Projects,
	homes: string[],
	reached: Scope["reached"],
): Promise<Scope> {
	const { stood, held, look, cutters } = known;
	return {
		roots: known.roots,
		others: [
			...Object.values(projects)
				.filter((p) => p.localId !== project.localId)
				.flatMap((p) => p.roots),
			...known.lost,
		],
		held: [...held.keys()],
		floor: (cwd) => floorOf(stood, cwd),
		homes,
		home: (
			(await $.env.get("HOME")) ??
			(await $.env.get("USERPROFILE")) ??
			""
		).replace(/[\\/]+$/, ""),
		temps: await tempsOf($, homes),
		since: project.since,
		look,
		cut: (text) => cutters.reduce((left, cut) => cut(left), text),
		reached,
	};
}

// ------------------------------------------------------------------------------------------------- the import from claude-mem

/** What the import asks of the sender: the way to neod, and the gate of a folder answered Yes. */
function importHost(
	$: Api,
	rt: Runtime,
	looks: Map<string, Known>,
): ImportHost {
	/** Cuts what the files of secrets of the known projects hold, for what has no folder any more. */
	let loose: Promise<Known["cutters"]> | undefined;
	const looseCutters = async () => {
		const known = { cutters: [], places: new Set<string>() };
		const projects = Object.values(await loadProjects($))
			.filter((p) => p.roots.length > 0)
			.sort((a, b) => b.used - a.used)
			.slice(0, NEAR_MAX);
		for (const project of projects)
			await cutNear($, rt, known, project.roots[0] as string, namesOf(project));
		return known.cutters as Known["cutters"];
	};
	return {
		post: (body) => post($, rt, "import", body),
		async folder(localId) {
			const projects = await loadProjects($);
			const project = projects[localId];
			if (project?.answer !== "yes") return null;
			const now = await $.clock.now();
			// a Yes just given, or one neod has not taken yet: in effect in a moment
			if (project.pending || isHeld(project, now)) return "later";
			const server = rt.server.get(localId);
			// asked about once; where neod still says nothing of it, it waits for the next session
			if (!server) return rt.asked ? "held" : "unheard";
			// held back: not judged now, and looked at again another time
			if (server.heldBack) return "held";
			const grant = grantOf(project, server, now);
			if (grant?.store !== "keep") return null;
			let known = looks.get(localId);
			if (!known || (await $.clock.now()) - known.at > LOOK_MS) {
				known = await knownOf($, rt, project, projects);
				looks.set(localId, known);
			}
			// without what a file of secrets holds, nobody can say what a text shows of it
			if (known.unclear !== undefined || known.look.unread.length > 0)
				return "held";
			const homes = await homesOf($);
			const scope = await scopeOf(
				$,
				known,
				project,
				projects,
				homes,
				async () => {},
			);
			const gate = createGate($, scope);
			return {
				...(grant.yesAt === undefined ? {} : { yesAt: grant.yesAt }),
				floor: (cwd) => Math.max(scope.since, scope.floor(cwd)),
				holds: gate.holds,
				cut: (text) => cutSecrets($, scope.cut, text),
			};
		},
		async cut(text) {
			loose ??= looseCutters();
			const cutters = await loose;
			return cutSecrets(
				$,
				(text) => cutters.reduce((left, cut) => cut(left), text),
				text,
			);
		},
	};
}

// --------------------------------------------------------------------------------------------- what leaves that is no row

/**
 * The record of the session's folder while neod may be asked about it: a Yes or "Only facts" in effect on both sides, and the
 * folder still the one that was answered for. Undefined otherwise. Everything of a session that leaves and is no row asks here.
 */
export async function approvedFolder(
	$: Api,
	rt: Runtime,
): Promise<string | undefined> {
	const localId = rt.open;
	if (!localId || rt.refused) return;
	const project = (await loadProjects($))[localId];
	const now = await $.clock.now();
	if (!project || !tellsNow(project, rt.server.get(localId), now)) return;
	const own = project.roots.filter((root) => rt.here.has(root));
	if (own.length === 0) return;
	const { roots, unclear } = await rootsNow($, rt, project);
	if (unclear !== undefined || !own.every((root) => roots.includes(root)))
		return;
	return localId;
}

/** Somebody may read along: a person at the prompt, or an app that draws the session. */
export const attended = (rt: Runtime): boolean => rt.interactive || rt.app;

/** Looks whether an app draws the session by now: one may join after the start. */
export async function seeApp($: Api, rt: Runtime): Promise<void> {
	if (attended(rt)) return;
	try {
		rt.app = (await $.session.surfaces()).some((each) => each !== "terminal");
	} catch {
		// a Claude Code that cannot say: none
	}
}

/**
 * `approvedFolder` for what Claude is given: text of the project and tools that read it. Where nobody is at the prompt and
 * no app draws the session, only a Yes gives any.
 */
export async function tellableFolder(
	$: Api,
	rt: Runtime,
): Promise<string | undefined> {
	const localId = await approvedFolder($, rt);
	if (!localId || attended(rt)) return localId;
	return (await loadProjects($))[localId]?.answer === "yes"
		? localId
		: undefined;
}

/** Where the session works now, and the project that is. */
export interface Worked {
	/** Undefined: nobody was asked about that folder. */
	localId: string | undefined;
	/** The folder, where it lies in that project: what is reported from there names it. */
	from?: string;
	cwd: string;
}

/**
 * The project of the folder the session works in now, by the rule rows go by: the recorded one with the nearest folder
 * around it, unless a repository of its own lies between, or that folder may have become another project. A temporary
 * folder is the session's own.
 */
export async function workedIn($: Api, rt: Runtime): Promise<Worked> {
	const cwd = await $.session.cwd();
	const real = await realPathOf($, cwd);
	const [best] = Object.values(await loadProjects($))
		.flatMap((project) =>
			project.roots
				.filter((root) => inside(real, root))
				.map((root) => ({ project, root: normalPath(root) })),
		)
		.sort(
			(a, b) =>
				b.root.length - a.root.length ||
				Number(b.project.localId === rt.open) -
					Number(a.project.localId === rt.open),
		);
	if (
		best &&
		!best.project.parted?.some((root) => normalPath(root) === best.root) &&
		!(await ownRepository($, real, best.root))
	)
		return { localId: best.project.localId, from: cwd, cwd };
	const temps = await tempsOf($, await homesOf($));
	const temporary = temps.some((temp) => inside(real, temp));
	return { localId: temporary ? rt.open : undefined, cwd };
}

/** Whether a repository of its own lies between a folder and the project's, at or above the folder. */
async function ownRepository(
	$: Api,
	folder: string,
	root: string,
): Promise<boolean> {
	for (
		let at = normalPath(folder);
		at !== root && at !== parentOf(at);
		at = parentOf(at)
	)
		if (
			(await $.fs.exists(`${at}/.git`).catch(() => false)) &&
			!(await worktreeOf($, at, root))
		)
			return true;
	return false;
}

/**
 * The record of a project while something of it may be written of or told: the folder the session works in by
 * `approvedFolder`, another one by its own record, which must say the same as neod, and whose folders must still be the
 * ones that were answered for.
 */
export async function approvedProject(
	$: Api,
	rt: Runtime,
	localId: string,
): Promise<Project | undefined> {
	if (rt.refused) return;
	if (localId === rt.open && (await approvedFolder($, rt)) !== localId) return;
	const project = (await loadProjects($))[localId];
	if (!project || localId === rt.open) return project;
	const now = await $.clock.now();
	if (!tellsNow(project, rt.server.get(localId), now)) return;
	return (await stillStands($, rt, project)) ? project : undefined;
}

/** Whether the folders of a project this session did not begin in are still the ones that were answered for. */
export async function stillStands(
	$: Api,
	rt: Runtime,
	project: Project,
): Promise<boolean> {
	const { roots, lost, unclear } = await rootsNow($, rt, project);
	return unclear === undefined && lost.length === 0 && roots.length > 0;
}

/**
 * A text of the session that is no row, a tool's argument, a note or what `/neo-remember` got, as it may leave: cut as a
 * row is, the values in the files of secrets too. `of`: the project it is of, else the folder the session works in. Null
 * when nothing of that project may be sent now.
 */
export async function passTexts(
	$: Api,
	rt: Runtime,
	texts: readonly string[],
	of: string | undefined = rt.open,
): Promise<string[] | null> {
	const project = of ? await approvedProject($, rt, of) : undefined;
	if (!project) return null;
	const projects = await loadProjects($);
	const known = await knownOf($, rt, project, projects);
	// without what a file of secrets holds, nobody can say what a text shows of it
	if (known.unclear !== undefined || known.look.unread.length > 0) return null;
	const cut = (text: string) =>
		known.cutters.reduce((left, one) => one(left), text);
	const out: string[] = [];
	for (const text of texts) out.push(await cutSecrets($, cut, text));
	return out;
}

/** What stands at the folders of a project now. */
async function rootsNow(
	$: Api,
	rt: Runtime,
	project: Project,
): Promise<Pick<Known, "roots" | "lost" | "held" | "unclear">> {
	const isOpen = rt.open === project.localId;
	const parted = new Set(project.parted ?? []);
	const held: Known["held"] = new Map();
	const { standing, unread } = await lookAtPlaces(
		$,
		project.roots.filter((root) => !parted.has(root)),
		(root) => isOpen && rt.here.has(root),
		rt.started,
	);
	if (unread !== undefined)
		return { roots: project.roots, lost: [], held, unclear: unread };
	const roots: string[] = [];
	const lost: string[] = [];
	for (const root of project.roots) {
		const is = standing.get(root) ?? "doubt";
		if (is === "same") {
			roots.push(root);
			rt.warned.delete(`${project.localId} ${root}`);
		} else if (is === "other") {
			lost.push(root);
			await sayReplaced($, rt, project, root);
		} else held.set(root, is);
	}
	return { roots, lost, held };
}

/** Whether something is to be said of a folder: once, until it is as it was again. */
function isNews(rt: Runtime, project: Project, root: string): boolean {
	const key = `${project.localId} ${root}`;
	if (rt.warned.has(key)) return false;
	rt.warned.add(key);
	return true;
}

async function sayReplaced(
	$: Api,
	rt: Runtime,
	project: Project,
	root: string,
): Promise<void> {
	if (isNews(rt, project, root))
		$.ui.log(
			`neod memory: ${tildePath(root, await homesOf($))} no longer is the project you answered for (${project.name}), as far as can be told. Nothing from there is sent for now. Start Claude Code there and it asks anew; what waits there until then stays on this computer.`,
		);
}

/** Says where rows wait, and for what. */
async function sayHeld(
	$: Api,
	rt: Runtime,
	project: Project,
	root: string,
	why: "gone" | "doubt" | undefined,
): Promise<void> {
	if (why !== "gone") return sayReplaced($, rt, project, root);
	if (isNews(rt, project, root))
		$.ui.log(
			`neod memory: ${tildePath(root, await homesOf($))} is gone or empty, so what was written there and not sent yet waits on this computer. It goes on when the folder is back. A No for ${project.name} ends the waiting.`,
		);
}

/** The project's own names are no secrets. */
const namesOf = (project: Project): string[] => [
	project.name,
	...project.roots.map(lastName),
	...(project.repository?.split("/") ?? []),
];

/** Folders of the system: nobody's project. */
const OF_THE_SYSTEM =
	/^\/(?:$|(?:private\/)?etc|usr|proc|sys|dev|s?bin|lib\w*|run|boot|System|Library)(?:\/|$)/;

/** The project around a path that a conversation reached outside its own: its repository, else the folder itself. */
async function placeAround(
	$: Api,
	path: string,
	homes: readonly string[],
): Promise<string | null> {
	if (OF_THE_SYSTEM.test(path)) return null;
	const wide = (folder: string) =>
		parentOf(folder) === "/" ||
		folder === "/" ||
		homes.some((home) => inside(home, folder));
	const found = await $.fs.stat(path, { resolve: true }).catch(() => null);
	const folder = found?.kind === "dir" ? path : parentOf(path);
	for (let at = normalPath(folder); !wide(at); at = parentOf(at))
		if (await $.fs.exists(`${at}/.git`)) return at;
	return wide(normalPath(folder)) ? null : normalPath(folder);
}

/** Says once what cannot be read and holds a project back. */
function warn($: Api, rt: Runtime, project: Project, why: string): void {
	if (rt.warned.has(project.localId)) return;
	rt.warned.add(project.localId);
	$.ui.log(
		`neod memory: ${why} It goes on by itself once the file can be read.`,
	);
}

/** Says once that a project is larger than is looked at, here and at the next hello to neod. */
async function tellLarge(
	$: Api,
	rt: Runtime,
	project: Project,
	tooLarge: boolean,
): Promise<void> {
	await updateProjects($, (all) => {
		const mine = all[project.localId];
		if (!mine) return;
		if (tooLarge) mine.tooLarge = true;
		else delete mine.tooLarge;
	});
	rt.again = true;
	if (tooLarge)
		$.ui.log(
			`neod memory: ${project.name} is too large to be searched wholly for .env and key files, so of its commands only the program’s name is sent. Messages, answers and changes go on.`,
		);
}

/** How many sessions that came from elsewhere a project keeps in mind. */
const GUESTS_MAX = 200;

/**
 * A session that went on in another project: its rows there are that project's, with its answer and its files of secrets. The
 * project is told of the transcript and reads it for itself.
 */
async function lend(
	$: Api,
	rt: Runtime,
	others: readonly Project[],
	folders: readonly string[],
	path: string,
): Promise<void> {
	const hosts = new Set<string>();
	for (const folder of folders) {
		const nearest = others
			.flatMap((p) => p.roots.map((root) => ({ id: p.localId, root, p })))
			.filter(({ root }) => inside(folder, root))
			.sort((a, b) => b.root.length - a.root.length)[0];
		if (nearest && !(nearest.p.guests ?? []).includes(path))
			hosts.add(nearest.id);
	}
	if (hosts.size === 0) return;
	await updateProjects($, (all) => {
		for (const id of hosts) {
			const host = all[id];
			if (host && !(host.guests ?? []).includes(path))
				host.guests = [...(host.guests ?? []), path].slice(-GUESTS_MAX);
		}
	});
	rt.again = true;
}

/**
 * The gate of one project as its folders stand: what of a transcript is its own, and how that may leave. `near`: places
 * outside it that the conversation reached, noted as it is read.
 */
async function gateOf(
	$: Api,
	rt: Runtime,
	project: Project,
	projects: Projects,
	known: Known,
	near: Set<string>,
) {
	const homes = await homesOf($);
	for (const folder of near)
		await cutNear($, rt, known, folder, namesOf(project));
	const others = Object.values(projects).filter(
		(p) => p.localId !== project.localId,
	);
	const gate = createGate(
		$,
		await scopeOf($, known, project, projects, homes, async (path) => {
			const place = await placeAround($, path, homes);
			if (place === null) return;
			near.add(place);
			await cutNear($, rt, known, place, namesOf(project));
		}),
	);
	return { gate, others };
}

/**
 * Saves how far one file is dealt with: up to the first of its rows that still waits for a note, else as far as it was
 * read. `noted`: rows a note was looked for just now.
 */
export async function keepMark(
	$: Api,
	noting: Noting,
	localId: string,
	session: string,
	path: string,
	noted: readonly MemoryRow[] = [],
): Promise<void> {
	const key = cursorKey(localId, path);
	const to = noting.read.get(key);
	if (!to) return;
	let first: { at: number; went?: Went } | undefined;
	for (const [buffer, rows] of noting.rows) {
		const of = partsOf(buffer);
		if (of.localId !== localId || of.session !== session) continue;
		for (const row of rows) {
			const from = noting.from.get(row.uuid);
			if (from?.key === key && (!first || from.at < first.at)) first = from;
		}
	}
	const place = first
		? {
				at: first.at,
				tail: first.at > 0 ? await tailOf($, path, first.at) : "",
				went: first.went,
			}
		: to;
	await writeMark($, localId, session, path, place, noted);
}

/**
 * The rows of this session's own files that neod has and that were not read for notes yet, whoever sent them: the process
 * that notes the session reads its transcript through the gate once more, as far as the cursor says neod is. `first`: from
 * when the session is noted.
 */
async function readOwnFile(
	$: Api,
	rt: Runtime,
	localId: string,
	file: LogFile,
	looks: Map<string, Known>,
	first: number,
): Promise<void> {
	const { noting } = rt;
	const key = cursorKey(localId, file.path);
	const cursor = (await $.store.get(key)) as Cursor | undefined;
	if (!cursor) return;
	const mark = await readMark($, localId, file.session, file.path);
	const start = noting.read.get(key) ?? mark;
	let at = start?.at ?? 0;
	let went = start?.went;
	// written anew, longer or shorter: what stands before the place is not what was read there
	if (
		at > 0 &&
		(at > file.size ||
			(await tailOf($, file.path, at).catch(() => "")) !== start?.tail)
	) {
		at = 0;
		went = undefined;
		for (const [buffer, rows] of noting.rows)
			noting.rows.set(
				buffer,
				rows.filter((row) => noting.from.get(row.uuid)?.key !== key),
			);
	}
	const near = new Set(cursor.near ?? []);
	const since = Math.max(first, noting.since, mark?.floor ?? 0);
	const noted = new Set(mark?.noted.map(([id]) => id));
	while (at < cursor.at) {
		const projects = await loadProjects($);
		const project = projects[localId];
		if (!project) return;
		const read = await readLines($, file, at);
		const end = read.lines.at(-1)?.end;
		// nothing from before is written of: passed over without the gate
		if (end !== undefined && end <= cursor.at && read.newest < since) {
			at = end;
			went = undefined;
			continue;
		}
		let known = looks.get(localId);
		if (!known || read.newest >= known.at) {
			known = await knownOf($, rt, project, projects);
			looks.set(localId, known);
		}
		if (known.unclear !== undefined || known.look.unread.length > 0) break;
		const { gate } = await gateOf($, rt, project, projects, known, near);
		const { segments, more } = await readSegments(
			$,
			file,
			at,
			read,
			gate,
			undefined,
			went,
		);
		const rows: MemoryRow[] = [];
		const from = at;
		for (const segment of segments) {
			if (segment.end > cursor.at) break;
			for (const row of segment.rows) {
				if (noted.has(row.uuid)) continue;
				rows.push(row);
				noting.from.set(row.uuid, { key, at, ...(went ? { went } : {}) });
			}
			at = segment.end;
			went = segment.went;
		}
		collect(
			noting,
			localId,
			file.session,
			file.lane ?? "",
			rows.filter(sendable).map(rowOf),
			since,
		);
		if (at === from || !more) break;
	}
	noting.read.set(key, {
		at,
		tail: at > 0 ? await tailOf($, file.path, at) : "",
		...(went ? { went } : {}),
		localId,
		session: file.session,
	});
	await keepMark($, noting, localId, file.session, file.path);
}

/** Reads what a note of this session may be written of, in every project that is answered Yes. */
async function readOwn($: Api, rt: Runtime): Promise<void> {
	if (!rt.noting.on || !rt.interactive || !rt.booted || rt.refused) return;
	const current = await $.session.id();
	const looks = new Map<string, Known>();
	let noter: { since: number } | null | undefined;
	for (const project of Object.values(await loadProjects($))) {
		const { localId } = project;
		const now = await $.clock.now();
		if (grantOf(project, rt.server.get(localId), now)?.store !== "keep")
			continue;
		if (noter === undefined) {
			noter = await claimNoter($, rt.noting, current, rt.owner, rt.started);
			if (noter) await heardSkips($, rt.noting, current);
		}
		// open a second time, and the other one notes it
		if (!noter) return;
		for (const file of await filesOf($, project, current))
			if (file.current)
				// one that cannot be read does not cost the others
				await readOwnFile($, rt, localId, file, looks, noter.since).catch(
					() => {},
				);
	}
}

/** Where this session's transcripts in the folder it works in end now, by the key of each file's cursor. */
export async function ownEnds(
	$: Api,
	rt: Runtime,
): Promise<[string, number][]> {
	const open = await approvedFolder($, rt);
	const project = open ? (await loadProjects($))[open] : undefined;
	if (!project) return [];
	const session = await $.session.id();
	return (await filesOf($, project, session))
		.filter((file) => file.current)
		.map((file) => [cursorKey(project.localId, file.path), file.size]);
}

/** Whether neod has them up to there: a sending may have left them, to another session or to later. */
export async function sentTo(
	$: Api,
	ends: readonly [string, number][],
): Promise<boolean> {
	for (const [key, end] of ends) {
		const cursor = (await $.store.get(key)) as Cursor | undefined;
		if ((cursor?.at ?? 0) < end) return false;
	}
	return true;
}

/** Whether neod has rows of this session in a project that no note was looked for in yet. */
async function hasOwnToRead(
	$: Api,
	rt: Runtime,
	project: Project,
): Promise<boolean> {
	if (!rt.noting.on || !rt.interactive || project.answer !== "yes")
		return false;
	const session = await $.session.id();
	if (!(await mayNote($, session, rt.owner))) return false;
	for (const file of await filesOf($, project, session)) {
		if (!file.current) continue;
		const key = cursorKey(project.localId, file.path);
		const cursor = (await $.store.get(key)) as Cursor | undefined;
		if (!cursor) continue;
		const to =
			rt.noting.read.get(key) ??
			(await readMark($, project.localId, session, file.path));
		if (cursor.at > (to?.at ?? 0)) return true;
	}
	return false;
}

/** Sends what is new in one file, piece by piece. */
async function sendFile(
	$: Api,
	rt: Runtime,
	localId: string,
	file: LogFile,
	isLast: boolean,
	looks: Map<string, Known>,
	/** Where the caller has only so long: it stops after a part that went, and the next call goes on there. */
	until?: number,
): Promise<Outcome> {
	const key = cursorKey(localId, file.path);
	const late = async () =>
		until !== undefined && (await $.clock.now()) >= until;
	const cursor = (await $.store.get(key)) as Cursor | undefined;
	let title = cursor?.title;
	let at = cursor?.at ?? 0;
	let went = cursor?.went;
	/** Places outside the project this conversation reached. */
	const near = new Set(cursor?.near ?? []);
	// shorter or written anew: from the front, neod drops what it has
	if (
		at > file.size ||
		(at > 0 && (await tailOf($, file.path, at)) !== cursor?.tail)
	) {
		at = 0;
		went = undefined;
	}
	const move = async (to: number, left: Went | undefined) => {
		at = to;
		went = left;
		await $.store.set(key, {
			at,
			tail: await tailOf($, file.path, at),
			...(title ? { title } : {}),
			...(went ? { went } : {}),
			...(near.size > 0 ? { near: [...near].slice(-NEAR_MAX) } : {}),
		} satisfies Cursor);
	};
	for (;;) {
		const projects = await loadProjects($);
		const project = projects[localId];
		const now = await $.clock.now();
		const mine = project && grantOf(project, rt.server.get(localId), now);
		if (!project || !mine) return "stop";
		if (!(await mayLeave($))) return "blocked";
		const homes = await homesOf($);
		// the rows first, the files of secrets after them: what a row shows was in such a file before the row was written
		const read = await readLines($, file, at);
		let known = looks.get(localId);
		if (!known || now - known.at > LOOK_MS || read.newest >= known.at) {
			known = await knownOf($, rt, project, projects);
			looks.set(localId, known);
		}
		const { look, unclear } = known;
		if (unclear !== undefined) {
			const { name } = project;
			warn(
				$,
				rt,
				project,
				`${unclear} cannot be read, so nobody can say whether that still is ${name}, and nothing of it is sent for now.`,
			);
			return "held";
		}
		if (look.unread.length > 0) {
			warn(
				$,
				rt,
				project,
				`${look.unread[0]} cannot be read, so nothing of ${project.name} is sent for now. What it holds could not be cut out.`,
			);
			return "held";
		}
		rt.warned.delete(localId);
		if ((project.tooLarge === true) === look.whole)
			await tellLarge($, rt, project, !look.whole);
		const { held } = known;
		const { gate, others } = await gateOf(
			$,
			rt,
			project,
			projects,
			known,
			near,
		);
		/** Folders this session went on in. */
		const elsewhere = new Set<string>();
		const {
			segments,
			more,
			held: waiting,
		} = await readSegments(
			$,
			file,
			at,
			read,
			gate,
			(cwd) => elsewhere.add(cwd),
			went,
		);
		if (elsewhere.size > 0)
			await lend($, rt, others, [...elsewhere], file.path);
		const end = async (): Promise<Outcome> => {
			if (waiting === undefined) return "ok";
			await sayHeld($, rt, project, waiting, held.get(waiting));
			return "held";
		};
		if (segments.length === 0) return end();
		let rows: MemoryRow[] = [];
		let bytes = 0;
		/** The end of the last piece that is wholly in `rows` or already confirmed. */
		let done = at;
		let left = went;
		const flush = async (final: boolean): Promise<Outcome> => {
			if (rows.length > 0) {
				const outcome = await deliverReadable(
					$,
					rt,
					localId,
					file,
					title,
					rows,
					final ? 0 : undefined,
				);
				if (outcome !== "ok") return outcome;
				rows = [];
				bytes = 0;
			}
			if (done > at) await move(done, left);
			return "ok";
		};
		for (const [index, segment] of segments.entries()) {
			const first = segment.rows.find((r) => r.kind === "message" && !r.lane);
			if (!title && first)
				title =
					titleOf(
						homes.reduce(
							(text, home) => text.replaceAll(home, "~"),
							first.text,
						),
					) || undefined;
			for (const row of segment.rows) {
				const size = new TextEncoder().encode(JSON.stringify(row)).length + 1;
				if (rows.length === ROWS_MAX || bytes + size > BYTES_MAX) {
					const outcome = await flush(false);
					if (outcome !== "ok") return outcome;
				}
				rows.push(row);
				bytes += size;
			}
			done = segment.end;
			left = segment.went;
			if (index === segments.length - 1) {
				const outcome = await flush(isLast && !more && waiting === undefined);
				if (outcome !== "ok") return outcome;
			} else if (await late()) return flush(false);
		}
		if (!more) return end();
		if (await late()) return "ok";
	}
}

/** Notes which projects have rows that wait, for the next hello to neod. `all`: every project was looked at. */
async function noteWaits(
	$: Api,
	rt: Runtime,
	waits: ReadonlySet<string>,
	all: boolean,
): Promise<void> {
	const change = (projects: Projects) => {
		let changed = false;
		for (const project of Object.values(projects)) {
			const is = waits.has(project.localId);
			if (is === (project.waits === true) || (!is && !all)) continue;
			changed = true;
			if (is) project.waits = true;
			else delete project.waits;
		}
		return changed;
	};
	if (!change(await loadProjects($))) return;
	await updateProjects($, change);
	rt.again = true;
}

/** The files of approved projects with something new in them. */
async function pending(
	$: Api,
	rt: Runtime,
): Promise<{ localId: string; file: LogFile }[]> {
	const current = await $.session.id();
	const work: { localId: string; file: LogFile }[] = [];
	// once in a session: what is kept of sessions whose transcripts are gone
	if (!rt.swept) {
		rt.swept = true;
		const there = new Set([current]);
		for (const project of Object.values(await loadProjects($)))
			for (const file of await filesOf($, project, current))
				there.add(file.session);
		await forgetSessions($, there);
	}
	const keys = await $.store.keys();
	for (const project of Object.values(await loadProjects($))) {
		const { localId } = project;
		if (!grantOf(project, rt.server.get(localId), await $.clock.now()))
			continue;
		const files = await filesOf($, project, current);
		const paths = new Set(files.map((f) => cursorKey(localId, f.path)));
		// Claude Code deletes old transcripts: their cursors go with them
		for (const dir of new Set(files.map((f) => folderOfSession(f.path))))
			for (const key of keys)
				if (key.startsWith(cursorKey(localId, `${dir}/`)) && !paths.has(key))
					await $.store.delete(key);
		for (const file of files) {
			const key = cursorKey(localId, file.path);
			const cursor = (await $.store.get(key)) as Cursor | undefined;
			if (cursor?.at === file.size) continue;
			// nothing in it is new enough: noted as dealt with, without reading it
			if (!cursor && file.size > 0 && !unsent(cursor, file, project.since)) {
				await $.store.set(key, {
					at: file.size,
					tail: await tailOf($, file.path, file.size),
				} satisfies Cursor);
				continue;
			}
			work.push({ localId, file });
		}
	}
	return work;
}

// -------------------------------------------------------------------------------------------------------------- activity

const ACTIVITY_MAX = 500;

/**
 * Whether something noted in `cwd` at `at` may go, by the rules a row written there then has to pass: the folder still the
 * one answered for, and nothing from before the answer or from before something else stood there.
 */
function standsFor(
	known: Known,
	project: Project,
	elsewhere: readonly string[],
	cwd: string,
	event: MemoryActivityEvent,
): "go" | "wait" | "never" {
	// a commit never from before the Yes itself, whatever older sessions are sent
	const from = event.type === "commit" ? commitFloor(project) : project.since;
	if (event.at < Math.max(from, floorOf(known.stood, cwd))) return "never";
	const nearest = (folders: Iterable<string>) =>
		Math.max(
			-1,
			...[...folders]
				.filter((folder) => inside(cwd, folder))
				.map((folder) => normalPath(folder).length),
		);
	const own = nearest(known.roots);
	const held = nearest(known.held.keys());
	const other = nearest([...elsewhere, ...known.lost]);
	if (held >= 0 && own <= held && other < held) return "wait";
	return own < 0 || other >= own ? "never" : "go";
}

/** A subject, branch or address as it may leave: cut as a row is, one line, cut to fit. */
async function cutText($: Api, known: Known, text: string): Promise<string> {
	const cut = (value: string) =>
		known.cutters.reduce((left, one) => one(left), value);
	const one = (await cutSecrets($, cut, text))
		.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
		.slice(0, 200);
	return /[\uD800-\uDBFF]$/.test(one) ? one.slice(0, -1) : one;
}

/** Only these fields of a report are sent; `full` false ("Only facts"): numbers only. */
async function eventOf(
	$: Api,
	known: Known,
	event: MemoryActivityEvent,
	full: boolean,
): Promise<MemoryActivityEvent> {
	const { at } = event;
	if (event.type === "usage") {
		const { key, model, agent, input, output, cacheRead, cacheWrite } = event;
		return {
			type: "usage",
			key,
			at,
			model,
			agent,
			input,
			output,
			cacheRead,
			cacheWrite,
			...(event.cost === undefined ? {} : { cost: event.cost }),
		};
	}
	if (event.type === "limit")
		return {
			type: "limit",
			at,
			window: event.window,
			percent: event.percent,
			...(event.resetsAt === undefined ? {} : { resetsAt: event.resetsAt }),
			account: event.account,
		};
	if (event.type === "commit") {
		const {
			author,
			nth,
			sha,
			branch,
			added,
			removed,
			files,
			subject,
			byClaude,
		} = event;
		return {
			type: "commit",
			at,
			author,
			nth,
			sha,
			...(full && branch !== undefined
				? { branch: await cutText($, known, branch) }
				: {}),
			added,
			removed,
			files,
			...(full && subject !== undefined
				? { subject: await cutText($, known, subject) }
				: {}),
			byClaude,
		};
	}
	const { url } = event;
	return {
		type: "pr",
		at,
		number: event.number,
		action: event.action,
		// an address something had to be cut from is none
		...(full && url !== undefined && (await cutText($, known, url)) === url
			? { url }
			: {}),
	};
}

const activityRequest = (
	grant: Grant,
	session: string,
	events: MemoryActivityEvent[],
	dropped: number,
): ActivityRequest => ({
	v: 1,
	localId: grant.localId,
	session,
	...(grant.yesAt === undefined ? {} : { yesAt: grant.yesAt }),
	events,
	...(dropped > 0 ? { dropped } : {}),
});

interface Report {
	grant: Grant;
	session: string;
	ids: string[];
	events: MemoryActivityEvent[];
}

/**
 * Sends what was noted about the work, through the same gate as the rows: a Yes, or "Only facts" while neod takes it (numbers
 * only), and each item by the folder and the time it was noted at. What is in doubt waits.
 */
async function sendActivity(
	$: Api,
	rt: Runtime,
	looks: Map<string, Known>,
): Promise<Reply["why"]> {
	if (rt.activityMissing) return "ok";
	const list = await queued($);
	if (list.length === 0) return "ok";
	const projects = await loadProjects($);
	const now = await $.clock.now();
	const done = new Set<string>();
	const reports = new Map<string, Report>();
	for (const item of list) {
		const project = projects[item.localId];
		if (!project || !tells(project.answer)) {
			done.add(item.id);
			continue;
		}
		// just chosen, not told yet, or nothing is taken of the folder now: it waits
		const grant = grantOf(project, rt.server.get(item.localId), now);
		if (!grant) continue;
		let known = looks.get(item.localId);
		if (!known) {
			known = await knownOf($, rt, project, projects);
			looks.set(item.localId, known);
		}
		// without what a file of secrets holds, nobody can say what a text shows of it
		if (known.unclear !== undefined || known.look.unread.length > 0) continue;
		const others = Object.values(projects)
			.filter((p) => p.localId !== item.localId)
			.flatMap((p) => p.roots);
		const stands = standsFor(known, project, others, item.cwd, item.event);
		if (stands === "never") done.add(item.id);
		if (stands !== "go") continue;
		const key = JSON.stringify([item.localId, item.session]);
		let report = reports.get(key);
		if (!report) {
			report = { grant, session: item.session, ids: [], events: [] };
			reports.set(key, report);
		}
		report.ids.push(item.id);
		report.events.push(
			await eventOf($, known, item.event, grant.store === "keep"),
		);
	}
	let why: Reply["why"] = "ok";
	sending: for (const { grant, session, ids, events } of reports.values()) {
		for (let from = 0; from < events.length; from += ACTIVITY_MAX) {
			if (!(await claim($, rt.owner))) {
				why = "blocked";
				break sending;
			}
			const lost = Number(await $.store.get(DROPPED)) || 0;
			const reply = await post(
				$,
				rt,
				"activity",
				activityRequest(
					grant,
					session,
					events.slice(from, from + ACTIVITY_MAX),
					lost,
				),
			);
			// neod has heard of it: only what was lost since is left to say
			if (lost > 0 && reply.why === "ok" && "stored" in reply.data)
				await $.store.set(
					DROPPED,
					Math.max(0, (Number(await $.store.get(DROPPED)) || 0) - lost),
				);
			if (reply.why === "away" && reply.status === 404) {
				rt.activityMissing = true;
				break sending;
			}
			if (reply.why !== "ok" && reply.why !== "rejected") {
				why = reply.why;
				break sending;
			}
			const { heldBack } =
				reply.why === "ok" ? heldIn(reply.data.heldBack) : {};
			// held back: it waits until neod takes it
			if (heldBack) {
				await holdBack($, rt, grant.localId, heldBack);
				break;
			}
			// taken, refused for good, or "stop": the next hello says why
			for (const id of ids.slice(from, from + ACTIVITY_MAX)) done.add(id);
		}
	}
	if (done.size > 0)
		await changeQueue($, (waiting) =>
			waiting.filter((item: Queued) => !done.has(item.id)),
		);
	return why;
}

// ---------------------------------------------------------------------------------------------------------------- counts

const countsRequest = (batch: string, hours: CountRow[]): CountsRequest => ({
	v: 1,
	batch,
	hours: hours.map(({ hour, model, input, output, cacheRead, cacheWrite }) => ({
		hour,
		model,
		input,
		output,
		cacheRead,
		cacheWrite,
	})),
});

async function sendCounts($: Api, rt: Runtime): Promise<Reply["why"]> {
	if (!(await counting($))) return "ok";
	await batchCounts($);
	for (const { key, batch, hours } of await countBatches($)) {
		const reply = await post($, rt, "counts", countsRequest(batch, hours));
		if (reply.why !== "ok" && reply.why !== "rejected") return reply.why;
		if (reply.why === "ok" && reply.data.stop === true) {
			await heardCounts($, false);
			return "ok";
		}
		await $.store.delete(key);
	}
	return "ok";
}

// ----------------------------------------------------------------------------------------------------------- running notes

/** For so long a note waits for neod, and a session for its summary. */
const NOTES_KEPT_MS = 7 * 86_400_000;
const NOTES_PER_REQUEST = 20;
/** A session that wrote nothing for this long is taken to be over. */
const NOTES_OVER_MS = 600_000;

/** Which of the later fields of a note neod takes; a request with a field it does not know is refused. */
interface Takes {
	replaces: boolean;
	quotes: boolean;
}

const noteInput = (note: MemoryNoteInput, takes: Takes): MemoryNoteInput => ({
	id: note.id,
	at: note.at,
	kind: note.kind,
	title: note.title,
	text: note.text,
	...(note.files ? { files: note.files } : {}),
	...(note.agent ? { agent: note.agent } : {}),
	...(note.first ? { first: note.first } : {}),
	...(note.last ? { last: note.last } : {}),
	...(takes.replaces && note.replaces ? { replaces: note.replaces } : {}),
	...(takes.quotes && note.quote && note.quoteRow
		? { quote: note.quote, quoteRow: note.quoteRow }
		: {}),
});

const notesRequest = (
	entry: StoredNotes,
	yesAt: number | undefined,
	notes: MemoryNoteInput[],
	summary: MemorySummaryInput | undefined,
	takes: Takes,
): NotesRequest => ({
	v: 1,
	localId: entry.localId,
	session: entry.session,
	...(yesAt === undefined ? {} : { yesAt }),
	...(notes.length > 0
		? { notes: notes.map((note) => noteInput(note, takes)) }
		: {}),
	...(summary
		? {
				summary: {
					id: summary.id,
					at: summary.at,
					asked: summary.asked,
					done: summary.done,
					learned: summary.learned,
					next: summary.next,
				},
			}
		: {}),
});

/** The short numbers neod gave the notes of a delivery, by their ids. */
const shortNumbers = (given: unknown) =>
	new Map(
		(Array.isArray(given) ? given : []).flatMap((entry): [string, number][] => {
			const { id, number } = (entry ?? {}) as Record<string, unknown>;
			return typeof id === "string" &&
				typeof number === "number" &&
				Number.isSafeInteger(number) &&
				number > 0
				? [[id, number]]
				: [];
		}),
	);

/**
 * One session's waiting notes and summary, in order, after its rows. What neod confirmed is marked; the entry goes once
 * nothing more will be made of it. Nothing is sent twice: neod takes an id once.
 */
async function sendNotesOf(
	$: Api,
	rt: Runtime,
	key: string,
	current: string,
): Promise<Reply["why"]> {
	const entry = await readNotes($, key);
	if (!entry) return "ok";
	const project = (await loadProjects($))[entry.localId];
	const now = await $.clock.now();
	// the folder is not answered Yes any more, or under another Yes: none of it goes
	if (
		project?.answer !== "yes" ||
		entry.yesAt !== project.yesAt ||
		older(rt.noting, entry) ||
		now - entry.at > NOTES_KEPT_MS
	) {
		await $.store.delete(key);
		return "ok";
	}
	const grant = grantOf(project, rt.server.get(entry.localId), now);
	if (grant?.store !== "keep") return "ok";
	// what neod has not had is kept whole
	const waiting = entry.notes.filter(
		(note): note is StoredNote & MemoryNoteInput =>
			!note.sent && note.title !== undefined,
	);
	let summary = entry.summary?.sent ? undefined : entry.summary;
	for (let from = 0; from < waiting.length || summary; ) {
		const notes = waiting.slice(from, from + NOTES_PER_REQUEST);
		from += notes.length;
		const last = from >= waiting.length;
		const request = notesRequest(
			entry,
			grant.yesAt,
			notes,
			last ? summary : undefined,
			rt.noting,
		);
		const reply = await post($, rt, "notes", request);
		// neod has no rows of this session yet: they go first, the notes next time
		if (reply.why === "away" && reply.status === 409) return "ok";
		if (reply.why !== "ok" && reply.why !== "rejected") return reply.why;
		const data = reply.why === "ok" ? reply.data : {};
		if (data.off === true) {
			await heardNotes($, rt, null);
			return "ok";
		}
		if (data.stop === true) {
			const { heldBack } = heldIn(data.heldBack);
			// held back: they wait until neod takes them
			if (heldBack) await holdBack($, rt, entry.localId, heldBack);
			else await $.store.delete(key);
			return "ok";
		}
		if (typeof data.refused === "number" && data.refused > 0)
			await noteLeft($, [
				{
					localId: entry.localId,
					what: notes.length > 0 ? "note" : "summary",
					why: "neod",
				},
			]);
		const sent = new Set(notes.map((note) => note.id));
		const summaryId = request.summary?.id;
		await changeNotes($, entry.localId, entry.session, (stored) => {
			if (data.gone === true) {
				// the owner deleted the conversation: what was written goes, and nothing more is
				stored.gone = true;
				stored.notes = [];
				delete stored.summary;
				delete stored.asks;
				return;
			}
			const numbers = shortNumbers(data.numbers);
			for (const note of stored.notes)
				if (sent.has(note.id)) {
					note.sent = true;
					const number = numbers.get(note.id);
					if (number) note.number = number;
				}
			// one that changed while this was on its way goes again, under the same id
			if (
				stored.summary &&
				stored.summary.id === summaryId &&
				stored.summary.at === request.summary?.at
			)
				stored.summary.sent = true;
		});
		if (data.gone === true) return "ok";
		if (last) summary = undefined;
	}
	const left = await readNotes($, key);
	if (
		left &&
		left.session !== current &&
		(left.ended || now - left.at > NOTES_OVER_MS) &&
		(left.gone || (!unsentNotes(left) && !uncovered(left)))
	)
		await $.store.delete(key);
	return "ok";
}

async function sendNotes($: Api, rt: Runtime): Promise<Reply["why"]> {
	if (!rt.noting.on) return "ok";
	const current = await $.session.id();
	for (const key of (await noteKeys($)).sort()) {
		const why = await sendNotesOf($, rt, key, current);
		if (why !== "ok") return why;
	}
	return "ok";
}

async function once($: Api, rt: Runtime): Promise<void> {
	if (rt.refused || !(await mayLeave($))) return;
	if (!(await claim($, rt.owner))) return later($, rt, BACKOFF_MS[0] as number);
	let away = false;
	try {
		const synced = await sync($, rt);
		// noted on this computer also while neod is away
		await look($, rt.open).catch(() => {});
		if (synced === "away") away = true;
		if (synced === "wait") return later($, rt, 0);
		if (synced !== "ok") return;
		/** What is known of each project, for this sending. */
		const looks = new Map<string, Known>();
		let outcome = await sendActivity($, rt, looks);
		if (outcome === "ok") outcome = await sendCounts($, rt);
		if (outcome === "away") {
			away = true;
			return;
		}
		if (outcome === "wait") return later($, rt, 0);
		if (outcome !== "ok") return;
		const work = await pending($, rt);
		const waits = new Set<string>();
		for (const [index, { localId, file }] of work.entries()) {
			try {
				const outcome = await sendFile(
					$,
					rt,
					localId,
					file,
					index === work.length - 1 && waits.size === 0,
					looks,
				);
				if (outcome === "held") {
					waits.add(localId);
					await noteWaits($, rt, waits, false);
				}
				if (outcome === "away") {
					away = true;
					return;
				}
				if (outcome === "refused" || outcome === "blocked") return;
				if (outcome === "wait") return later($, rt, 0);
			} catch {
				// one unreadable file does not hold up the others; it is tried again next time
			}
		}
		await noteWaits($, rt, waits, true);
		const notes = await sendNotes($, rt);
		if (notes === "away") {
			away = true;
			return;
		}
		if (notes === "wait") return later($, rt, 0);
		// neod is reached again
		await pauseEnds($, "away");
		const told = await sendNoteStatus($, rt);
		if (told === "away") {
			away = true;
			return;
		}
		if (told === "wait") return later($, rt, 0);
		rt.failures = 0;
		// last, so that it is never in the way of what this session writes
		const imported = await importStep(
			$,
			importHost($, rt, looks),
			rt.importing,
		);
		if (imported === "away") {
			away = true;
			return;
		}
		if (imported === "wait") return later($, rt, 0);
		if (imported === "again") {
			// neod is asked about the folder, once
			rt.again ||= !rt.asked;
			rt.asked = true;
			return;
		}
		rt.asked = false;
		if (imported === "more") return later($, rt, IMPORT_PAUSE_MS);
		// asked now and then, so that the owner's decision is heard where nothing else happens
		if ([...rt.server.values()].some((server) => server.heldBack))
			return later($, rt, HELD_ASK_MS);
	} finally {
		await release($, rt.owner);
		if (away) {
			if (rt.noting.on) await pauseBegins($, "away");
			const delay = BACKOFF_MS[Math.min(rt.failures, BACKOFF_MS.length - 1)];
			rt.failures++;
			await later($, rt, delay as number);
		}
	}
}

/** Sends everything that may go. One run at a time in a process, one sender at a time on the computer. */
export async function send($: Api, rt: Runtime): Promise<void> {
	if (rt.running) {
		rt.again = true;
		return;
	}
	rt.running = true;
	let over = () => {};
	rt.flushed = new Promise<void>((resolve) => {
		over = resolve;
	});
	try {
		do {
			rt.again = false;
			await once($, rt);
			// here, so that two never read at once; also when another process did the sending
			await readOwn($, rt);
		} while (rt.again);
	} catch {
		// never anything Claude Code would notice
	} finally {
		rt.running = false;
		over();
	}
	rt.noting.sent?.();
}

/** Sends, and waits until what there is to send now has gone or could not. */
export async function sendAll($: Api, rt: Runtime): Promise<void> {
	await send($, rt);
	await rt.flushed;
}

/** Sends after a pause, not before neod wants to be asked again; a new call replaces the one that waits. */
export async function later($: Api, rt: Runtime, ms: number): Promise<void> {
	const held = rt.holdUntil - (await $.clock.now());
	rt.timer?.cancel();
	rt.timer = $.clock.after(Math.max(ms, held), () => {
		void send($, rt);
	});
}

// ------------------------------------------------------------------------------------------------- the `neod` command

/** Tells neod once that claude-mem is here, and about how many notes, so that it can start their import. */
export async function tellNotes($: Api, rt: Runtime): Promise<void> {
	if (!(await claim($, rt.owner))) return;
	try {
		if ((await sync($, rt)) !== "ok") return;
		await importStep($, importHost($, rt, new Map()), rt.importing);
	} finally {
		await release($, rt.owner);
	}
}

/** How far the conversations of one project are, in bytes of its transcripts. */
export interface Sending {
	localId: string;
	name: string;
	size: number;
	done: number;
}

export interface Piece {
	/** Why the piece ended early; empty: it ran its time, or nothing was left. */
	why: string;
	projects: Sending[];
	/** Projects a file of failed for, and ones that wait for a file of secrets to be readable. */
	failed: string[];
	held: string[];
	/** Ones neod takes nothing of any more. */
	stopped: string[];
	/** claude-mem's notes: not asked for in neod, being imported, or nothing left for now. */
	notes: "off" | "running" | "done";
}

async function sendingOf($: Api, rt: Runtime): Promise<Sending[]> {
	const current = await $.session.id();
	const now = await $.clock.now();
	const out: Sending[] = [];
	for (const project of Object.values(await loadProjects($))) {
		const { localId, name } = project;
		if (!grantOf(project, rt.server.get(localId), now)) continue;
		let size = 0;
		let done = 0;
		for (const file of await filesOf($, project, current)) {
			const key = cursorKey(localId, file.path);
			const cursor = (await $.store.get(key)) as Cursor | undefined;
			size += file.size;
			done += Math.min(cursor?.at ?? 0, file.size);
		}
		out.push({ localId, name, size, done });
	}
	return out;
}

/**
 * One piece of `neod memory import`: conversations that wait, until `until`, then claude-mem's notes. A project that fails
 * does not stop the others; `skip` are those that failed in an earlier piece. How far each file went is kept as ever, so
 * what is stopped goes on later.
 */
export async function sendPiece(
	$: Api,
	rt: Runtime,
	/** For how long, counted from when it is known what waits: looking through many projects sends nothing yet. */
	forMs: number,
	skip: ReadonlySet<string>,
): Promise<Piece> {
	const piece: Piece = {
		why: "",
		projects: [],
		failed: [],
		held: [],
		stopped: [],
		notes: "off",
	};
	if (rt.refused) return { ...piece, why: "refused" };
	if (!(await claim($, rt.owner))) return { ...piece, why: "busy" };
	const failed = new Set<string>();
	const held = new Set<string>();
	const stopped = new Set<string>();
	try {
		const synced = await sync($, rt);
		if (synced !== "ok") return { ...piece, why: synced };
		const looks = new Map<string, Known>();
		const work = (await pending($, rt)).filter((w) => !skip.has(w.localId));
		const until = (await $.clock.now()) + forMs;
		for (const [index, { localId, file }] of work.entries()) {
			if (failed.has(localId) || held.has(localId) || stopped.has(localId))
				continue;
			// something goes in every part, however long the look took
			if (index > 0 && (await $.clock.now()) >= until) break;
			let outcome: Outcome;
			try {
				const last = index === work.length - 1;
				outcome = await sendFile($, rt, localId, file, last, looks, until);
			} catch {
				failed.add(localId);
				continue;
			}
			if (outcome === "held") held.add(localId);
			else if (outcome === "stop") stopped.add(localId);
			else if (outcome === "rejected") failed.add(localId);
			else if (outcome !== "ok") {
				piece.why = outcome;
				break;
			}
		}
		// the notes come after the conversations, as in a session
		while (piece.why === "" && rt.importing.wanted !== null) {
			const step = await importStep($, importHost($, rt, looks), rt.importing);
			piece.notes = step === "ok" ? "done" : "running";
			if (step === "away" || step === "wait") piece.why = step;
			if (step !== "more" || (await $.clock.now()) >= until) break;
		}
		piece.projects = await sendingOf($, rt);
	} finally {
		await release($, rt.owner);
	}
	return {
		...piece,
		failed: [...failed],
		held: [...held],
		stopped: [...stopped],
	};
}
