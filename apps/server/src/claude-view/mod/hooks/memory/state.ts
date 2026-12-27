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
	vcs: {
		detect: (input: { path: string }) => Promise<{
			root: string;
			mainRoot: string | null;
			remote: string | null;
		} | null>;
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
		/** Where the session draws: `terminal` and the apps that joined; empty in a plain `-p` run. */
		surfaces: () => Promise<readonly string[]>;
		id: () => Promise<string>;
		root: () => Promise<string>;
		/** Where the session works now: a `cd` moves it. */
		cwd: () => Promise<string>;
		repo: () => Promise<{ root: string; remote: string | null } | null>;
		version: () => Promise<{ version: string }>;
		redact: (text: string) => Promise<string>;
		usage: () => Promise<{
			rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[];
			cost?: { usd: number; hasUnknownPrice?: true };
		}>;
		identity: () => Promise<{ accountId?: string }>;
		append: (row: {
			message: {
				type: "user";
				/** A row a person can open. Claude Code takes a name only as a literal written in the call. */
				name?: `neo.${string}`;
				content: { type: "text"; text: string }[];
			};
		}) => Promise<unknown>;
	};
	model: {
		complete: (request: Record<string, unknown>) => Promise<{
			isAnswered: boolean;
			text?: string;
			reason?: string;
			status?: number | null;
			/** The answer's own numbers; zeros where none arrived. */
			usage?: {
				input_tokens?: number;
				output_tokens?: number;
				cache_read_input_tokens?: number | null;
				cache_creation_input_tokens?: number | null;
			};
		}>;
	};
	process: {
		run(
			argv: string[],
			init: {
				cwd: string;
				timeoutMs: number;
				env: Record<string, string>;
			},
		): Promise<{
			exitCode: number;
			stdout: string;
			/** Claude Code cut off what was past its limit. */
			isStdoutTruncated?: boolean;
		}>;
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
	tool: {
		register: (
			spec: Record<string, unknown>,
		) => Promise<{ dispose: () => Promise<void> }>;
	};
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
/** Of the folder the session starts in, or of `named`, which the `neod` command names. */
export async function identify($: Api, named?: string): Promise<Identity> {
	const start = named ?? (await $.session.root());
	let repo: { root: string; remote: string | null } | null = null;
	try {
		if (named === undefined) repo = await $.session.repo();
		else {
			const copy = await $.vcs.detect({ path: named });
			if (copy)
				repo = { root: copy.mainRoot ?? copy.root, remote: copy.remote };
		}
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

export interface Project extends Identity {
	/** When an answer was last given here or heard from neod. */
	answeredAt?: number;
	/** Folders of it that may have become another project: nothing of them is sent until somebody answered there. */
	parted?: string[];
	/** The random id neod knows the folder by. */
	localId: string;
	/** Folders of Claude Code's transcripts that belong to it. */
	dirs: string[];
	/** Which folder the sessions of each of these were started in. */
	startedIn?: Record<string, string>;
	/** So many messages of an earlier record of its folder wait and are not sent: to be said once. */
	left?: number;
	/** Transcripts of other projects' sessions that went on in this one. */
	guests?: string[];
	answer: MemoryAnswer | null;
	older: boolean | null;
	/**
	 * The last No or "Only facts" of this folder, until a Yes: said to neod again, so that it holds after neod was restored
	 * or this computer was connected anew. `at`: when it was first seen here.
	 */
	closed?: { answer: "no" | "facts"; at: number; revision: number };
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
	/** When the Yes in force was given: older sessions move `since` back, never this (`commitFloor`). */
	saidAt?: number;
	/** "Only facts": neod has taken it once, and `since` is that moment. */
	taking?: true;
	/** neod's `yesAt` for the Yes or "Only facts" this computer goes by. */
	yesAt?: number;
	/** It was said here that neod holds the project back (`heldBack`), until neod no longer does. */
	heldTold?: true;
	/** The answer was No once, here or as neod says: the older sessions hold what was written then. */
	wasNo?: true;
	/** When neod was last heard about this folder, and how far this computer's clock was from neod's then. */
	heard?: { at: number; offset: number };
	used: number;
	/** It was not searched wholly; and what neod was last told of that. */
	tooLarge?: boolean;
	toldLarge?: boolean;
	/** Rows of it are held here, for a folder that is gone or in doubt, or a file that cannot be read; and as neod was told. */
	waits?: boolean;
	toldWaits?: boolean;
	/** A Yes or "Only facts" (or older sessions) just chosen: not in effect before `until`, and what stood before it. */
	held?: {
		until: number;
		before: Pick<
			Project,
			| "answer"
			| "older"
			| "since"
			| "saidAt"
			| "pending"
			| "described"
			| "yesAt"
		>;
	};
}

/**
 * From when on a commit is the owner's to send: the Yes itself, or the moment "Only facts" was first taken. "Send the older
 * sessions" moves the start of the conversations back, never this. Where the moment is not known, neod's time for the Yes
 * says it; without either, no commit goes.
 */
export function commitFloor(project: Project): number {
	const said =
		project.saidAt ??
		(project.yesAt === undefined
			? undefined
			: project.yesAt + (project.heard?.offset ?? 0));
	if (project.older === true) return said ?? Number.POSITIVE_INFINITY;
	return Math.max(said ?? 0, project.since);
}

/** How long after the last question an answer that lets more leave takes effect. */
export const HOLD_MS = 60_000;
/** For a day as it is said to the person. */
export const MONTHS =
	"January February March April May June July August September October November December".split(
		" ",
	);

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

/** Reads, changes and writes one thing of the store in one step, also against other sessions. */
export async function updateStored(
	$: Api,
	key: string,
	change: (value: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
	for (let attempt = 0; attempt < 10; attempt++) {
		const held = await $.store.get(key, { isVersioned: true });
		const value = object(held.value);
		change(value);
		const { isSet } = await $.store.set(key, value, {
			ifVersion: held.version,
		});
		if (isSet) return value;
	}
	throw new Error("the store is busy");
}

/** Keeps what was held back, whatever becomes of the answer besides a Yes that can no longer be undone. */
function keepClosed(project: Project, now: number): void {
	const { answer, revision } = project;
	if (answer === "no") project.wasNo = true;
	if (answer === "no" || answer === "facts") {
		if (project.closed?.answer !== answer)
			project.closed = { answer, at: now, revision };
		else if (revision > project.closed.revision)
			project.closed.revision = revision;
	} else if (answer === "yes" && !isHeld(project, now)) delete project.closed;
}

/** Every change of the projects goes through here. */
export async function updateProjects(
	$: Api,
	change: (projects: Projects) => void,
): Promise<Projects> {
	const now = await $.clock.now();
	return (await updateStored($, "projects", (value) => {
		change(value as Projects);
		for (const project of Object.values(value as Projects))
			keepClosed(project, now);
	})) as Projects;
}

export function randomId(): string {
	return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
		const r = Math.floor(Math.random() * 16);
		return (c === "x" ? r : (r & 3) | 8).toString(16);
	});
}

// ------------------------------------------------------------------------------------------------------ the installation

const isInstallationId = (value: unknown): value is string =>
	typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

/**
 * The random id of this installation, kept in the plugin's store (the plugin writes no file): at first the one in the file
 * the command that connects a computer wrote, else one made here. neod keeps every id a connection said, the command's
 * included, so both still link. By it neod knows the computer again when it is connected anew, so that a later No holds for
 * what it sent before. Never shown or logged.
 */
export async function installationId($: Api): Promise<string | undefined> {
	const held = await $.store.get("installation", { isVersioned: true });
	if (isInstallationId(held.value)) return held.value;
	const home =
		(await $.env.get("HOME")) ?? (await $.env.get("USERPROFILE")) ?? "";
	const written = home
		? (
				await $.fs
					.read(`${normalPath(home)}/.config/neo/installation`)
					.catch(() => "")
			).trim()
		: "";
	const made = isInstallationId(written)
		? written
		: [...crypto.getRandomValues(new Uint8Array(16))]
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("");
	const { isSet } = await $.store.set("installation", made, {
		ifVersion: held.version,
	});
	if (isSet) return made;
	// a second session was first: the one that stands counts
	const stands = await $.store.get("installation");
	return isInstallationId(stands) ? stands : undefined;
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
	const left = Number(by.until) - now;
	// one further ahead than a claim lasts is of a clock that was set back
	if (by.owner !== owner && left > 0 && left <= CLAIM_MS) return false;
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
