// What the memory part keeps on the computer and knows about it: the settings, which project a folder is, the answers, and how
// far each transcript has been sent. Everything is in the plugin's store, shared by all sessions of this computer.

import type { MemoryAnswer } from "./memory.js";
import {
	cleanRemote,
	homeVariants,
	plainName,
	shownFolder,
} from "./memory-rows.js";

type Timer = { cancel: () => void };

/** The slice of the mods API the memory part uses (as register.ts does, so the files stand alone). */
export interface Api {
	env: { get: (name: string) => Promise<string | undefined> };
	fs: {
		read(path: string): Promise<string>;
		read(
			path: string,
			options: { as: "bytes"; offset: number; length: number },
		): Promise<{ base64: string }>;
		list: (path: string) => Promise<
			{
				name: string;
				kind: "file" | "dir" | "other";
				size: number;
				mtimeMs: number;
				/** A symbolic link, which is listed as `other`. */
				isLink: boolean;
			}[]
		>;
		stat: (
			path: string,
			options: { resolve: true },
		) => Promise<{
			kind?: "file" | "dir" | "other";
			size?: number;
			realPath?: string;
		}>;
		exists: (path: string) => Promise<boolean>;
	};
	store: {
		get(key: string): Promise<unknown>;
		get(
			key: string,
			options: { isVersioned: true },
		): Promise<{ value: unknown; version: number }>;
		set(key: string, value: unknown): Promise<unknown>;
		set(
			key: string,
			value: unknown,
			options: { ifVersion: number },
		): Promise<{ isSet: boolean }>;
		delete: (key: string) => Promise<unknown>;
		keys: () => Promise<string[]>;
	};
	http: {
		fetch: (
			url: string,
			init: Record<string, unknown>,
		) => Promise<{ status: number; text: string }>;
	};
	clock: {
		now: () => Promise<number>;
		after: (ms: number, fn: () => void) => Timer;
	};
	session: {
		info: () => Promise<{
			transcriptPath: string;
			dataRules?: readonly string[];
		}>;
		id: () => Promise<string>;
		root: () => Promise<string>;
		repo: () => Promise<{ root: string; remote: string | null } | null>;
		version: () => Promise<{ version: string }>;
		redact: (text: string) => Promise<string>;
	};
	ui: {
		ask: (
			question: string,
			options: { header: string; options: string[] },
		) => Promise<string>;
		log: (text: string) => void;
		toast: (text: string) => void;
	};
	prompt: {
		read: () => Promise<{ text: string }>;
		fill: (args: { text: string; mode: "insert" }) => Promise<unknown>;
	};
	command: { register: (spec: Record<string, unknown>) => Promise<unknown> };
}

// -------------------------------------------------------------------------------------------------------------- settings

export interface Config {
	/** `https://host[:port][/path]`, without a slash at the end. */
	base: string;
	token: string;
}

/** The address and token of the plugin's settings; null: the memory part does nothing at all. HTTPS only. */
export function memoryConfig(options: unknown): Config | null {
	const fields = (options ?? {}) as {
		memory_url?: unknown;
		memory_token?: unknown;
	};
	const { memory_url: url, memory_token: token } = fields;
	if (typeof url !== "string" || typeof token !== "string") return null;
	if (!/^https:\/\/[^\s/?#@\\]+(?:\/[^\s?#\\]*)?$/.test(url)) return null;
	if (!/^[\x21-\x7e]{1,200}$/.test(token)) return null;
	return { base: url.replace(/\/+$/, ""), token };
}

/** The first Claude Code whose mods can do all this part needs. */
const NEEDED = [2, 1, 326];

export async function newEnough($: Api): Promise<boolean> {
	const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(
		(await $.session.version()).version,
	);
	if (!parts) return false;
	for (let i = 0; i < 3; i++) {
		const have = Number(parts[i + 1]);
		if (have !== NEEDED[i]) return have > (NEEDED[i] as number);
	}
	return true;
}

/**
 * Why nothing may leave the computer at all, in the words `/neo-memory` shows, or null. Read before each request: certificates
 * are checked, and Claude Code has said that no data rule of an organisation applies (`[]`; no answer counts as one).
 */
export async function stopped($: Api): Promise<string | null> {
	if ((await $.env.get("NODE_TLS_REJECT_UNAUTHORIZED")) === "0")
		return "NODE_TLS_REJECT_UNAUTHORIZED is 0, so certificates are not checked: nothing is sent.";
	const rules = (await $.session.info()).dataRules;
	if (rules === undefined)
		return "Claude Code has not said yet whether data rules apply: nothing is sent for now.";
	if (rules.length !== 0)
		return "Claude Code reports data rules of an organisation: nothing is sent.";
	return null;
}

// (function declarations: the engine follows `$` across files into these only)
export async function mayLeave($: Api): Promise<boolean> {
	return (await stopped($)) === null;
}

// ----------------------------------------------------------------------------------------------------------------- paths

const DRIVE = /^[A-Za-z]:/;

/** An absolute path with `/`, without `.`, `..` and a slash at the end; a Windows drive path in lower case. */
export function normalPath(path: string): string {
	const windows = DRIVE.test(path);
	const out: string[] = [];
	for (const part of (windows ? path.replaceAll("\\", "/") : path).split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") out.pop();
		else out.push(part);
	}
	return windows ? out.join("/").toLowerCase() : `/${out.join("/")}`;
}

export function inside(path: string, folder: string): boolean {
	const child = normalPath(path);
	const parent = normalPath(folder);
	return (
		child === parent ||
		child.startsWith(parent.endsWith("/") ? parent : `${parent}/`)
	);
}

export const parentOf = (path: string): string =>
	path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))) || "/";

const nameOf = (path: string): string =>
	path
		.replace(/[\\/]+$/, "")
		.split(/[\\/]/)
		.at(-1) ?? "";

/** Where a path leads with every link followed; for a file that is gone, where its folder leads. */
export async function realPathOf($: Api, path: string): Promise<string> {
	try {
		return (await $.fs.stat(path, { resolve: true })).realPath ?? path;
	} catch {
		const parent = parentOf(path);
		if (parent === path || parent === "/") return path;
		return `${await realPathOf($, parent)}/${nameOf(path)}`;
	}
}

/** The ways the home folder of this user is written. */
export async function homesOf($: Api): Promise<string[]> {
	const home =
		(await $.env.get("HOME")) ?? (await $.env.get("USERPROFILE")) ?? "";
	return home === "" ? [] : homeVariants(home, await realPathOf($, home));
}

// ------------------------------------------------------------------------------------------------------------- projects

export interface Identity {
	/** The repository's address, else the folder: what one answer is for. */
	key: string;
	name: string;
	/** As the question shows it. */
	label: string;
	roots: string[];
	/** Sent only with a Yes or "Only facts". */
	repository?: string;
	folder?: string;
}

/** Which project the session works in: the repository by its remote, else its root, else the folder it was started in. */
export async function identify($: Api): Promise<Identity> {
	const start = await $.session.root();
	let repo: { root: string; remote: string | null } | null = null;
	try {
		repo = await $.session.repo();
	} catch {
		// no version control to ask
	}
	const homes = await homesOf($);
	// a repository around the whole home folder (kept settings files) is not what anybody means by "this project"
	const around = (folder: string) => homes.some((h) => inside(h, folder));
	const top = repo?.root && !around(repo.root) ? repo.root : start;
	const inRepo = repo !== null && top === repo.root;
	const repository =
		inRepo && repo?.remote
			? (cleanRemote(repo.remote) ?? undefined)
			: undefined;
	const folder = shownFolder(top, homes);
	const atHome = homes.some((h) => normalPath(h) === normalPath(top));
	const name = plainName(
		repository ? nameOf(repository) : atHome ? "home folder" : nameOf(top),
	);
	const roots = new Set([top, start]);
	for (const root of [...roots]) roots.add(await realPathOf($, root));
	const kind = repository
		? repository.slice("https://".length)
		: inRepo
			? "a repository"
			: "not a repository";
	return {
		key: repository ?? `folder:${normalPath(top)}`,
		name,
		label: `${folder ?? name} · ${kind}`,
		roots: [...roots],
		...(repository ? { repository } : {}),
		...(folder ? { folder } : {}),
	};
}

/**
 * What a folder of a project was known by when it was last seen. On this computer only. A path alone says little: another
 * repository may stand there a month later, and no answer was given for that one.
 */
export interface Mark {
	/** The address of the repository's `origin`, without a user or a password in it. */
	origin?: string;
	/** The commit it was at. */
	head?: string;
	/** Files that lie in it: name, size and time of the last change. */
	files: [string, number, number][];
	names: string[];
}

const MARK_FILES = 40;
const MARK_NAMES = 100;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** What stands at a folder now. */
export interface Seen {
	mark: Mark;
	/** git's own log of the commits it was at. */
	log: string;
	/** What is there and cannot be read: nobody can say what the folder is. */
	unread?: string;
}

/** Null: nothing stands there, or an empty folder. */
async function seen(
	$: Api,
	root: string,
	homes: readonly string[],
): Promise<Seen | null> {
	const entries = await $.fs.list(root).catch(() => null);
	if (entries === null)
		return (await $.fs.exists(root).catch(() => true))
			? { mark: { files: [], names: [] }, log: "", unread: root }
			: null;
	if (entries.length === 0) return null;
	const mark: Mark = {
		files: entries
			.filter((entry) => entry.kind === "file")
			.sort((a, b) => a.mtimeMs - b.mtimeMs)
			.slice(0, MARK_FILES)
			.map(({ name, size, mtimeMs }) => [name, size, mtimeMs]),
		names: entries.map(({ name }) => name).slice(0, MARK_NAMES),
	};
	const read = (path: string) => $.fs.read(path).catch(() => "");
	const from = (path: string, folder: string) =>
		normalPath(/^(?:\/|[A-Za-z]:)/.test(path) ? path : `${folder}/${path}`);
	let top = normalPath(root);
	while (!(await $.fs.exists(`${top}/.git`).catch(() => false))) {
		const up = parentOf(top);
		if (up === "/" || up === top || homes.some((home) => inside(home, up)))
			return { mark, log: "" };
		top = up;
	}
	const linked = /^gitdir:\s*(.+?)\s*$/m.exec(await read(`${top}/.git`))?.[1];
	const git = linked ? from(linked, top) : `${top}/.git`;
	const shared = (await read(`${git}/commondir`)).trim();
	const common = shared ? from(shared, git) : git;
	const settings = `${common}/config`;
	const config = await $.fs.read(settings).catch(() => null);
	if (config === null && (await $.fs.exists(settings).catch(() => true)))
		return { mark, log: "", unread: settings };
	const section = /^\s*\[remote "origin"\]([^[]*)/m.exec(config ?? "")?.[1];
	const url = /^\s*url\s*=\s*(\S.*?)\s*$/m.exec(section ?? "")?.[1];
	const origin = url === undefined ? null : cleanRemote(url);
	if (origin !== null) mark.origin = origin;
	let head = (await read(`${git}/HEAD`)).trim();
	const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
	if (ref !== undefined) {
		head = (await read(`${common}/${ref}`)).trim();
		if (head === "")
			head =
				(await read(`${common}/packed-refs`))
					.split("\n")
					.find((line) => line.endsWith(` ${ref}`))
					?.split(" ")[0] ?? "";
	}
	if (COMMIT.test(head)) mark.head = head;
	return { mark, log: await read(`${git}/logs/HEAD`) };
}

/** Whether what stands at a folder now is what it was known by. */
function isSame(was: Mark, now: Mark, log: string): boolean {
	if (was.origin !== undefined) return now.origin === was.origin;
	if (
		was.head !== undefined &&
		(now.head === was.head || log.includes(was.head))
	)
		return true;
	if (
		was.files.some(([name, size, time]) =>
			now.files.some((f) => f[0] === name && f[1] === size && f[2] === time),
		)
	)
		return true;
	// a folder with few files, all of them written since
	return (
		was.head === undefined &&
		now.head === undefined &&
		was.names.every((name) => now.names.includes(name))
	);
}

/** The marks of folders as they are now; those where nothing stands are left out. */
export async function marksOf(
	$: Api,
	roots: readonly string[],
): Promise<Map<string, Seen>> {
	const homes = await homesOf($);
	const out = new Map<string, Seen>();
	for (const root of roots) {
		const now = await seen($, root, homes);
		if (now) out.set(root, now);
	}
	return out;
}

/** Whether a folder of a project is still the one the answer was given for. Where nothing stands any more, nothing else does. */
export function isStillOf(
	project: Project,
	root: string,
	now: Seen | undefined,
): boolean {
	const was = project.marks?.[root];
	if (!now || now.unread !== undefined) return true;
	if (was) return isSame(was, now.mark, now.log);
	return (
		now.mark.origin === undefined || now.mark.origin === project.repository
	);
}

export interface Project extends Identity {
	/** What each of its folders is known by. */
	marks?: Record<string, Mark>;
	/** The random id neod knows the folder by. */
	localId: string;
	/** Folders of Claude Code's transcripts that belong to it. */
	dirs: string[];
	/** Transcripts of other projects' sessions that went on in this one. */
	guests?: string[];
	answer: MemoryAnswer | null;
	older: boolean | null;
	/** Noted where nobody could be asked: neod is not told of the folder until someone is there. */
	quiet?: boolean;
	/** neod's counter of changes of the answer, as last heard. */
	revision: number;
	/** Answered here, not yet taken by neod. */
	pending: boolean;
	/** neod has the folder and repository. */
	described: boolean;
	/** Rows written before this are not sent; 0: all. */
	since: number;
	/** neod's `yesAt` for the Yes this computer goes by. */
	yesAt?: number;
	/** When neod was last heard about this folder, and how far this computer's clock was from neod's then. */
	heard?: { at: number; offset: number };
	used: number;
	/** It has more folders than are looked at; and what neod was last told of that. */
	tooLarge?: boolean;
	toldLarge?: boolean;
	/** A Yes or "Only facts" (or older sessions) just chosen: not in effect before `until`, and what stood before it. */
	held?: {
		until: number;
		before: Pick<
			Project,
			"answer" | "older" | "since" | "pending" | "described" | "yesAt"
		>;
	};
}

/** How long after the last question an answer that lets more leave takes effect. */
export const HOLD_MS = 60_000;

/** Whether the answer just chosen may still be undone, and nothing of it is sent. */
export const isHeld = (project: Project, now: number): boolean =>
	project.held !== undefined && now < project.held.until;

export type Projects = Record<string, Project>;

const object = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

export async function loadProjects($: Api): Promise<Projects> {
	return object(await $.store.get("projects")) as Projects;
}

/** Reads, changes and writes the projects in one step, also against other sessions. */
export async function updateProjects(
	$: Api,
	change: (projects: Projects) => void,
): Promise<Projects> {
	for (let attempt = 0; attempt < 10; attempt++) {
		const held = await $.store.get("projects", { isVersioned: true });
		const projects = object(held.value) as Projects;
		change(projects);
		const { isSet } = await $.store.set("projects", projects, {
			ifVersion: held.version,
		});
		if (isSet) return projects;
	}
	throw new Error("the store is busy");
}

export function randomId(): string {
	return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
		const r = Math.floor(Math.random() * 16);
		return (c === "x" ? r : (r & 3) | 8).toString(16);
	});
}

// --------------------------------------------------------------------------------------------------------------- cursors

/** Where the calls of one answer may have left the session, by the id of the answer. */
export interface Went {
	id: string;
	folders: string[] | null;
}

export interface Cursor {
	/** Bytes of the file that are dealt with: confirmed by neod, or nothing to send. */
	at: number;
	/** The bytes just before `at`, to notice a file that was written anew. */
	tail: string;
	title?: string;
	/** The last answer with calls in it, and the folders they may have left the session in; null: nobody can say. */
	went?: Went;
	/** Folders outside the project this conversation reached: what their files of secrets hold is cut too. Paths only. */
	near?: string[];
}

export const cursorKey = (localId: string, path: string) =>
	`c:${localId}:${path}`;

/** Forgets how far a project was sent, so that everything is looked at again; neod drops what it has. */
export async function forgetCursors($: Api, localId: string): Promise<void> {
	for (const key of await $.store.keys())
		if (key.startsWith(`c:${localId}:`)) await $.store.delete(key);
}

// ------------------------------------------------------------------------------------------------------------ one sender

const CLAIM_MS = 120_000;

/** Takes or keeps the right to send; false while another session holds it. */
export async function claim($: Api, owner: string): Promise<boolean> {
	const held = await $.store.get("sender", { isVersioned: true });
	const now = await $.clock.now();
	const by = object(held.value);
	if (by.owner !== owner && Number(by.until) > now) return false;
	return (
		await $.store.set(
			"sender",
			{ owner, until: now + CLAIM_MS },
			{ ifVersion: held.version },
		)
	).isSet;
}

export async function release($: Api, owner: string): Promise<void> {
	if (object(await $.store.get("sender")).owner === owner)
		await $.store.delete("sender");
}
