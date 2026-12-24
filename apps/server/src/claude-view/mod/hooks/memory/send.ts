// Everything that leaves the computer goes through `post` here, and each request is built by one function that names every
// field it sends. The transcript is the queue: a file's cursor moves only after neod confirmed what was before it.

import { changeQueue, look, type Queued, queued } from "./activity.js";
import { batchCounts, countBatches, counting, heardCounts } from "./counts.js";
import type {
	ActivityRequest,
	AnswerRequest,
	CountRow,
	CountsRequest,
	HelloProject,
	HelloRequest,
	MemoryActivityEvent,
	MemoryAnswer,
	MemoryRow,
	RowsRequest,
} from "./memory.js";
import { titleOf } from "./memory-rows.js";
import { type LogFile, logFiles, readRange, readSegments } from "./rows.js";
import {
	type Api,
	type Config,
	type Cursor,
	claim,
	cursorKey,
	forgetCursors,
	homesOf,
	inside,
	isHeld,
	loadProjects,
	mayLeave,
	type Project,
	release,
	updateProjects,
} from "./state.js";

const ROWS_MAX = 500;
/** Below neod's 2 MiB, with room for the rest of the request. */
const BYTES_MAX = 1_900_000;
const FOLDERS_MAX = 500;
const TIMEOUT_MS = 10_000;
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000];
/** neod's "later" without a time, and the longest wait taken from it at once. */
const LATER_S = 60;
const LATER_MAX_S = 86_400;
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
	failures: number;
	/** This neod has no timeline yet: nothing more of it is sent by this process. */
	activityMissing?: boolean;
	/** Whether somebody reads what Claude Code says in this session. */
	interactive: boolean;
	/** neod refused the token: nothing more in this process. */
	refused: boolean;
	/** neod said "later": nothing is asked of it before this time. */
	holdUntil: number;
	asking: boolean;
	booted: boolean;
	/** The project of the folder this session works in. */
	open?: string;
	/** The answers as neod last gave them. */
	server: Map<string, HelloProject>;
	timer?: { cancel: () => void };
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
	holdUntil: 0,
	asking: false,
	booted: false,
	server: new Map(),
});

// ------------------------------------------------------------------------------------------------------------- requests

const helloRequest = (
	folders: readonly { localId: string; name: string }[],
): HelloRequest => ({
	v: 1,
	folders: folders
		.slice(0, FOLDERS_MAX)
		.map(({ localId, name }) => ({ localId, name })),
});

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
		(row.lane === undefined || (text(row.lane, 100) && row.lane !== ""))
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
});

const tells = (answer: MemoryAnswer | null) =>
	answer === "yes" || answer === "facts";

/** The repository and the folder go with a Yes or "Only facts" only. */
function answerRequest(project: Project, answer: MemoryAnswer): AnswerRequest {
	const { localId, name, repository, folder } = project;
	// a Yes given here and not yet asked about older sessions means "from now on", whatever neod still has from before
	const older = !tells(answer)
		? null
		: (project.older ?? (project.pending && answer === "yes" ? false : null));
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
	readonly [granted]: true;
}

/**
 * A Yes given or taken here, in effect (not just chosen), and the same Yes in neod's last answer. Either side's anything else
 * stops the sending.
 */
export function grantOf(
	project: Project | undefined,
	server: HelloProject | undefined,
	now: number,
): Grant | null {
	return project?.answer === "yes" &&
		!project.pending &&
		!isHeld(project, now) &&
		server?.answer === "yes"
		? ({ localId: project.localId } as Grant)
		: null;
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
	rows: rows.filter(sendable).map(rowOf),
	...(waiting === undefined ? {} : { waiting }),
});

type Reply =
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
async function post(
	$: Api,
	rt: Runtime,
	path: "hello" | "answer" | "rows" | "activity" | "counts",
	body:
		| HelloRequest
		| AnswerRequest
		| RowsRequest
		| ActivityRequest
		| CountsRequest,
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
		(p.answer === null ||
			["yes", "facts", "no", "later"].includes(p.answer as string))
		? {
				localId: p.localId,
				answer: p.answer as MemoryAnswer | null,
				older: typeof p.older === "boolean" ? p.older : null,
				revision: p.revision,
			}
		: null;
}

/** Takes over an answer neod has, given in the app or by this computer. Returns whether older sessions are newly wanted. */
function adopt(
	project: Project,
	answer: MemoryAnswer,
	older: boolean | null,
	now: number,
	started: number,
): boolean {
	const wanted = older === true && project.older !== true;
	if (answer !== project.answer) {
		if (answer === "yes")
			// what was written under another answer stays here
			project.since =
				project.answer === null || project.answer === "later" ? started : now;
		project.answer = answer;
		project.older = older;
	} else if (older !== null) project.older = older;
	// what lets less leave, decided in the app, ends the minute; a Yes there does not shorten it
	if (answer !== "yes") delete project.held;
	if (project.older === true) project.since = 0;
	return wanted;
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

async function hasWaiting($: Api, project: Project): Promise<boolean> {
	const current = await $.session.id();
	for (const dir of project.dirs)
		for (const file of await logFiles($, dir, current)) {
			const key = cursorKey(project.localId, file.path);
			const cursor = (await $.store.get(key)) as Cursor | undefined;
			if (unsent(cursor, file, project.since)) return true;
		}
	return false;
}

/**
 * The folders neod is told of: the one that is open, those with a Yes and something left to send (and those with a Yes inside
 * them, whose rows may be among it), and those with a No neod has not confirmed. No other name leaves the computer.
 */
async function named($: Api, rt: Runtime): Promise<Project[]> {
	const now = await $.clock.now();
	const all = Object.values(await loadProjects($)).sort(
		(a, b) =>
			Number(b.localId === rt.open) - Number(a.localId === rt.open) ||
			b.used - a.used,
	);
	const approved = (p: Project) => p.answer === "yes" && !isHeld(p, now);
	// folders with something noted about their work: asked about before any of it goes
	const noted = new Set(
		rt.activityMissing ? [] : (await queued($)).map((item) => item.localId),
	);
	const list: Project[] = [];
	for (const project of all)
		if (
			project.localId === rt.open ||
			(project.pending && project.answer === "no") ||
			(noted.has(project.localId) &&
				tells(project.answer) &&
				!isHeld(project, now)) ||
			(approved(project) && (await hasWaiting($, project)))
		)
			list.push(project);
	// neod's word on a folder inside an approved one is needed before its rows go with the outer one's
	const around = list.filter(approved).flatMap((p) => p.roots);
	for (const project of all)
		if (
			!list.includes(project) &&
			approved(project) &&
			project.roots.some((root) => around.some((o) => inside(root, o)))
		)
			list.push(project);
	return list.slice(0, FOLDERS_MAX);
}

/** Tells neod the folders and takes over its answers; then gives it those it has not had. */
export async function sync($: Api, rt: Runtime): Promise<Reply["why"]> {
	const list = await named($, rt);
	// only what neod answers now counts as its word
	if (list.length === 0) {
		rt.server = new Map();
		return "ok";
	}
	const reply = await post($, rt, "hello", helloRequest(list));
	if (reply.why !== "ok") return reply.why;
	await heardCounts($, reply.data.countNo === true);
	const answers = Array.isArray(reply.data.projects) ? reply.data.projects : [];
	rt.server = new Map(
		answers
			.map(heard)
			.filter((p): p is HelloProject => p !== null)
			.map((p) => [p.localId, p]),
	);
	const now = await $.clock.now();
	const wanted: string[] = [];
	const projects = await updateProjects($, (all) => {
		wanted.length = 0;
		for (const project of Object.values(all)) {
			const server = rt.server.get(project.localId);
			if (!server) continue;
			if (server.revision > project.revision) {
				// a No given here and not yet told wins over anything else
				const keep = project.pending && project.answer === "no";
				if (server.answer !== null && !(keep && server.answer !== "no")) {
					if (adopt(project, server.answer, server.older, now, rt.started))
						wanted.push(project.localId);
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
				project.described = false;
				project.revision = server.revision;
				delete project.held;
			}
		}
	});
	for (const localId of wanted) await forgetCursors($, localId);
	for (const project of Object.values(projects)) {
		const answer = project.answer;
		const server = rt.server.get(project.localId);
		const undescribed =
			tells(answer) && !project.described && server?.answer === answer;
		if (!server || !answer || !(project.pending || undescribed)) continue;
		// just chosen and still to be undone: not told yet
		if (isHeld(project, await $.clock.now())) continue;
		const sent = await post($, rt, "answer", answerRequest(project, answer));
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
			// neod may make the answer narrower (a project blocked for all computers), never wider
			if (stored.answer !== null && stored.answer !== "yes")
				mine.answer = stored.answer;
		});
	}
	return "ok";
}

// ------------------------------------------------------------------------------------------------------------------- rows

const TAIL = 32;

async function tailOf($: Api, path: string, at: number): Promise<string> {
	const length = Math.min(TAIL, at);
	if (length === 0) return "";
	return String.fromCharCode(
		...(await readRange($, path, at - length, length)),
	);
}

type Outcome =
	"ok" | "stop" | "away" | "wait" | "rejected" | "blocked" | "refused";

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
		const answer = (reply.data.answer ?? null) as MemoryAnswer | null;
		rt.server.set(localId, {
			localId,
			// a stop is a stop, whatever it names
			answer: answer === "yes" ? null : answer,
			older: null,
			revision: rt.server.get(localId)?.revision ?? 0,
		});
		await updateProjects($, (all) => {
			const project = all[localId];
			// an answer chosen here while the delivery was under way stays
			if (project?.answer !== "yes") return;
			project.answer = answer ?? "later";
			project.older = null;
			project.pending = false;
			delete project.held;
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

/** Sends what is new in one file, piece by piece. */
async function sendFile(
	$: Api,
	rt: Runtime,
	localId: string,
	file: LogFile,
	isLast: boolean,
): Promise<Outcome> {
	const key = cursorKey(localId, file.path);
	const cursor = (await $.store.get(key)) as Cursor | undefined;
	let title = cursor?.title;
	let at = cursor?.at ?? 0;
	// shorter or written anew: from the front, neod drops what it has
	if (
		at > file.size ||
		(at > 0 && (await tailOf($, file.path, at)) !== cursor?.tail)
	)
		at = 0;
	const move = async (to: number) => {
		at = to;
		await $.store.set(key, {
			at,
			tail: await tailOf($, file.path, at),
			...(title ? { title } : {}),
		} satisfies Cursor);
	};
	for (;;) {
		const projects = await loadProjects($);
		const project = projects[localId];
		const now = await $.clock.now();
		if (!project || !grantOf(project, rt.server.get(localId), now))
			return "stop";
		if (!(await mayLeave($))) return "blocked";
		const homes = await homesOf($);
		// a folder neod was not asked about just now counts as one without a Yes
		const rootsWhere = (yes: boolean) =>
			Object.values(projects)
				.filter((p) => !!grantOf(p, rt.server.get(p.localId), now) === yes)
				.flatMap((p) => p.roots);
		const { segments, more } = await readSegments($, file, at, {
			roots: project.roots,
			blocked: rootsWhere(false),
			open: rootsWhere(true),
			homes,
			since: project.since,
		});
		if (segments.length === 0) return "ok";
		let rows: MemoryRow[] = [];
		let bytes = 0;
		/** The end of the last piece that is wholly in `rows` or already confirmed. */
		let done = at;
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
			if (done > at) await move(done);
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
			if (index === segments.length - 1) {
				const outcome = await flush(isLast && !more);
				if (outcome !== "ok") return outcome;
			}
		}
		if (!more) return "ok";
	}
}

/** The files of approved projects with something new in them. */
async function pending(
	$: Api,
	rt: Runtime,
): Promise<{ localId: string; file: LogFile }[]> {
	const current = await $.session.id();
	const work: { localId: string; file: LogFile }[] = [];
	const keys = await $.store.keys();
	for (const project of Object.values(await loadProjects($))) {
		const { localId } = project;
		if (!grantOf(project, rt.server.get(localId), await $.clock.now()))
			continue;
		for (const dir of project.dirs) {
			const files = await logFiles($, dir, current);
			const paths = new Set(files.map((f) => cursorKey(localId, f.path)));
			// Claude Code deletes old transcripts: their cursors go with them
			if (files.length > 0)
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
	}
	return work;
}

// -------------------------------------------------------------------------------------------------------------- activity

const ACTIVITY_MAX = 500;

/** Only these fields of a report are sent; `full` false ("Only facts"): numbers only. */
function eventOf(
	event: MemoryActivityEvent,
	full: boolean,
): MemoryActivityEvent {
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
			...(event.costTotal === undefined ? {} : { costTotal: event.costTotal }),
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
		const { sha, branch, added, removed, files, subject, byClaude } = event;
		return {
			type: "commit",
			at,
			sha,
			...(full && branch !== undefined ? { branch } : {}),
			added,
			removed,
			files,
			...(full && subject !== undefined ? { subject } : {}),
			byClaude,
		};
	}
	return {
		type: "pr",
		at,
		number: event.number,
		action: event.action,
		...(full && event.url !== undefined ? { url: event.url } : {}),
	};
}

const activityRequest = (
	localId: string,
	session: string,
	items: Queued[],
	full: boolean,
): ActivityRequest => ({
	v: 1,
	localId,
	session,
	events: items.map((item) => eventOf(item.event, full)),
});

/**
 * Sends what was noted about the work. A folder has to be a Yes or "Only facts" here and in neod's last answer; where either
 * side says anything else, what waits for it is dropped.
 */
async function sendActivity($: Api, rt: Runtime): Promise<Reply["why"]> {
	if (rt.activityMissing) return "ok";
	const list = await queued($);
	if (list.length === 0) return "ok";
	const projects = await loadProjects($);
	const now = await $.clock.now();
	const gone = new Set<string>();
	const groups = new Map<string, Queued[]>();
	for (const item of list) {
		const project = projects[item.localId];
		const server = rt.server.get(item.localId);
		if (!project || !tells(project.answer)) {
			gone.add(item.id);
			continue;
		}
		// just chosen: neod is not told yet, so it has no word on it
		if (project.pending || isHeld(project, now) || !server) continue;
		if (!tells(server.answer)) {
			gone.add(item.id);
			continue;
		}
		const key = JSON.stringify([item.localId, item.session]);
		const group = groups.get(key);
		if (group) group.push(item);
		else groups.set(key, [item]);
	}
	let why: Reply["why"] = "ok";
	sending: for (const group of groups.values()) {
		const { localId, session } = group[0] as Queued;
		for (let from = 0; from < group.length; from += ACTIVITY_MAX) {
			const items = group.slice(from, from + ACTIVITY_MAX);
			if (!(await claim($, rt.owner))) {
				why = "blocked";
				break sending;
			}
			const full =
				projects[localId]?.answer === "yes" &&
				rt.server.get(localId)?.answer === "yes";
			const reply = await post(
				$,
				rt,
				"activity",
				activityRequest(localId, session, items, full),
			);
			if (reply.why !== "ok") {
				if (reply.why === "away" && reply.status === 404)
					rt.activityMissing = true;
				// what neod cannot read it never will
				else if (reply.why === "rejected") {
					for (const item of items) gone.add(item.id);
					continue;
				} else why = reply.why;
				break sending;
			}
			if (reply.data.stop === true) {
				for (const item of group) gone.add(item.id);
				break;
			}
			if (typeof reply.data.stored !== "number") {
				why = "away";
				break sending;
			}
			for (const item of items) gone.add(item.id);
		}
	}
	if (gone.size > 0)
		await changeQueue($, (all) => all.filter((item) => !gone.has(item.id)));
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
		const noted = await sendActivity($, rt);
		if (noted === "away") {
			away = true;
			return;
		}
		if (noted === "wait") return later($, rt, 0);
		if (noted === "refused" || noted === "blocked") return;
		const sums = await sendCounts($, rt);
		if (sums === "away") {
			away = true;
			return;
		}
		if (sums === "wait") return later($, rt, 0);
		if (sums === "refused" || sums === "blocked") return;
		const work = await pending($, rt);
		for (const [index, { localId, file }] of work.entries()) {
			try {
				const outcome = await sendFile(
					$,
					rt,
					localId,
					file,
					index === work.length - 1,
				);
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
		rt.failures = 0;
	} finally {
		await release($, rt.owner);
		if (away) {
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
	try {
		do {
			rt.again = false;
			await once($, rt);
		} while (rt.again);
	} catch {
		// never anything Claude Code would notice
	} finally {
		rt.running = false;
	}
}

/** Sends after a pause, not before neod wants to be asked again; a new call replaces the one that waits. */
export async function later($: Api, rt: Runtime, ms: number): Promise<void> {
	const held = rt.holdUntil - (await $.clock.now());
	rt.timer?.cancel();
	rt.timer = $.clock.after(Math.max(ms, held), () => {
		void send($, rt);
	});
}
