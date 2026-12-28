// What the `neod` command asks of the plugin: `claude -p "/neo-tool <request file>"`, started from the command's own empty
// folder, so that no project's hooks or settings are read and no model is called. The command scans the folders; which
// project a folder is and what is answered stays here. Of a list it ticked neod gets what the card there shows: per project
// the name, the folder as shown with "~", the answer and the counts. The answers are taken over, with the repository address,
// when the owner has confirmed the list there, by the command's own run only.

import { type Mark, markOf, seenAt } from "./folders.js";
import type { MemoryAnswer } from "./memory.js";
import { post, type Runtime, tellNotes } from "./send.js";
import {
	type Api,
	homesOf,
	identify,
	inside,
	loadProjects,
	mayLeave,
	normalPath,
	type Projects,
	randomId,
} from "./state.js";

export const TOOL_COMMAND = "neo-tool";
export const TOOL_MARK = "neod-tool:";
const TOOL_FOLDER = ".config/neo/neod-run";
const ROWS_MAX = 500;
const FOLDERS_MAX = 50;
const LABEL_MAX = 400;

interface Folder {
	path: string;
	/** The folders of its conversations, below Claude Code's `projects`. */
	dirs: string[];
	sessions: number;
	notes: number | null;
}

interface Ticked extends Folder {
	answer: "yes" | "facts";
	older: boolean;
}

/** A ticked folder as it was when the list was made: what is applied has to be this still. */
export interface Held extends Ticked {
	/** The id its project has, or gets. */
	id: string;
	key: string;
	roots: string[];
	/** For a folder no repository address names: what was in it. */
	marks: Record<string, Mark>;
	/** What was answered then. */
	was: MemoryAnswer | null;
}

/** The list handed to neod, kept until the owner decided. */
export interface Waiting {
	id: string;
	at: number;
	items: Held[];
}

type Left =
	| "gone"
	| "home"
	| "root"
	| "above-home"
	| "temp"
	| "no"
	| "below-no"
	| "above-no"
	| "unreadable";

export interface Looked {
	path: string;
	key: string;
	name: string;
	label: string;
	/** The folder a Yes would be for: the repository's, where there is one. */
	root: string;
	roots: string[];
	id?: string;
	answer: MemoryAnswer | null;
	older: boolean | null;
	left?: Left;
}

export const answered = (data: unknown): string =>
	`${TOOL_MARK}${JSON.stringify({ v: 1, ...(data as object) })}`;

const failed = (why: string) => answered({ ok: false, why });

/** Whether this session is one the `neod` command started: then nothing else of memory starts. */
export async function byTool($: Api): Promise<boolean> {
	const root = normalPath(await $.session.root());
	return (await homesOf($)).some(
		(home) => root === normalPath(`${home}/${TOOL_FOLDER}`),
	);
}

// a declared function: Claude Code loads no module that hands `$` to anything else
export async function loadWaiting($: Api): Promise<Waiting | undefined> {
	return (await $.store.get("list")) as Waiting | undefined;
}

const text = (value: unknown): value is string =>
	typeof value === "string" && value !== "" && value.length < 4096;

/** `under`: where Claude Code keeps what belongs to this user; a request names nothing else to be read and sent. */
function foldersOf(value: unknown, under: readonly string[]): Ticked[] {
	if (!Array.isArray(value)) return [];
	const own = (dir: unknown): dir is string =>
		text(dir) &&
		!dir.split("/").includes("..") &&
		under.some((home) => inside(dir, `${home}/`)) &&
		/\/projects\/[^/]+$/.test(dir);
	return value.flatMap((raw) => {
		const f = (raw ?? {}) as Partial<Ticked>;
		if (!text(f.path) || !f.path.startsWith("/")) return [];
		return [
			{
				path: f.path,
				dirs: Array.isArray(f.dirs) ? f.dirs.filter(own) : [],
				sessions: Number.isSafeInteger(f.sessions) ? (f.sessions as number) : 0,
				notes: Number.isSafeInteger(f.notes) ? (f.notes as number) : null,
				answer: f.answer === "facts" ? "facts" : "yes",
				older: f.older === true,
			},
		];
	});
}

const same = (a: string, b: string) => normalPath(a) === normalPath(b);

/** Why a project with these folders cannot be ticked. Every way to it counts, a link as the folder it leads to. */
function leftOut(
	roots: readonly string[],
	homes: readonly string[],
	temp: readonly string[],
	no: readonly string[],
): Left | undefined {
	const any = (test: (root: string) => boolean) => roots.some(test);
	if (any((r) => no.some((n) => same(r, n)))) return "no";
	if (any((r) => homes.some((h) => same(r, h)))) return "home";
	if (any((r) => same(r, "/"))) return "root";
	if (
		any(
			(r) =>
				same(r, "/home") ||
				same(r, "/Users") ||
				homes.some((h) => inside(h, r)),
		)
	)
		return "above-home";
	if (any((r) => temp.some((t) => inside(r, t)))) return "temp";
	if (any((r) => no.some((n) => inside(r, n)))) return "below-no";
	// a Yes here would cover the folder answered No below it
	if (any((r) => no.some((n) => inside(n, r)))) return "above-no";
	return undefined;
}

/** What a folder is, and why it cannot be ticked, where it cannot. */
export async function lookAt(
	$: Api,
	projects: Projects,
	path: string,
): Promise<Looked> {
	const unknown = {
		path,
		key: `gone:${path}`,
		name: path.slice(path.lastIndexOf("/") + 1),
		label: path,
		root: path,
		roots: [path],
		answer: null,
		older: null,
	};
	// one folder that cannot be looked at does not stop the others
	try {
		if (!(await $.fs.exists(path))) return { ...unknown, left: "gone" };
		const identity = await identify($, path);
		const root = identity.roots[0] ?? path;
		const all = Object.values(projects);
		const known = all.find((p) => p.key === identity.key);
		const temp = [
			"/tmp",
			"/private/tmp",
			"/var/folders",
			"/private/var/folders",
			(await $.env.get("TMPDIR")) ?? "",
		].filter((t) => t.length > 1);
		const no = all
			.filter((p) => p.answer === "no" && p.key !== identity.key)
			.flatMap((p) => p.roots);
		const left =
			known?.answer === "no"
				? "no"
				: leftOut(identity.roots, await homesOf($), temp, no);
		return {
			path,
			key: identity.key,
			name: identity.name,
			label: identity.label,
			root,
			roots: identity.roots,
			...(known ? { id: known.localId } : {}),
			answer: known?.answer ?? null,
			older: known?.older ?? null,
			...(left ? { left } : {}),
		};
	} catch {
		return { ...unknown, key: `unreadable:${path}`, left: "unreadable" };
	}
}

/** What became of the list that waits, as `applyWaiting` of the ask flow says it. */
export interface Applied {
	state: string;
	applied?: number;
	/** Taken over here, and neod could not be told yet. */
	unsent?: number;
	/** Ticked folders not taken over: not what they were, or answered more strictly since. */
	skipped?: number;
	why?: string;
}

export async function statusReply($: Api, list: Applied): Promise<string> {
	const all = Object.values(await loadProjects($));
	const count = (answer: string) =>
		all.filter((p) => p.answer === answer).length;
	const waiting = await loadWaiting($);
	return answered({
		ok: true,
		yes: count("yes"),
		facts: count("facts"),
		no: count("no"),
		list: list.state,
		waiting: waiting?.items.length ?? 0,
		applied: list.applied ?? 0,
		skipped: list.skipped ?? 0,
		unsent: list.unsent ?? 0,
		...(list.why ? { away: list.why } : {}),
	});
}

interface Row {
	name: string;
	label: string;
	answer: "yes" | "facts";
	older: boolean;
	sessions: number;
	notes: number | null;
	folders?: string[];
}

/** A folder as the list and the card in neod show it. */
const shown = (path: string, homes: readonly string[]): string => {
	const home = homes.find((h) => same(path, h) || inside(path, `${h}/`));
	return (home ? `~${path.slice(home.length)}` : path).slice(0, LABEL_MAX);
};

async function propose($: Api, rt: Runtime, items: Ticked[]): Promise<string> {
	const projects = await loadProjects($);
	const homes = await homesOf($);
	const rows = new Map<string, Row>();
	const paths = new Map<string, string[]>();
	const held: Held[] = [];
	const made = new Map<string, string>();
	for (const item of items) {
		const seen = await lookAt($, projects, item.path);
		if (seen.left) continue;
		const marks: Record<string, Mark> = {};
		try {
			if (seen.key.startsWith("folder:"))
				for (const root of seen.roots)
					marks[root] = markOf(await seenAt($, root, undefined));
		} catch {
			continue;
		}
		const id = seen.id ?? made.get(seen.key) ?? randomId();
		made.set(seen.key, id);
		held.push({
			...item,
			id,
			key: seen.key,
			roots: seen.roots,
			marks,
			was: seen.answer,
		});
		const row = rows.get(seen.key) ?? {
			name: seen.name,
			label: shown(seen.root, homes),
			answer: item.answer,
			older: false,
			sessions: 0,
			notes: 0,
		};
		rows.set(seen.key, row);
		if (item.answer === "yes") row.answer = "yes";
		row.older ||= item.older;
		row.sessions += item.sessions;
		// notes come with older conversations of a Yes only; null: there may be some
		if (item.answer === "yes" && item.older)
			row.notes =
				row.notes === null || item.notes === null
					? null
					: row.notes + item.notes;
		paths.set(seen.key, [
			...(paths.get(seen.key) ?? []),
			shown(item.path, homes),
		]);
	}
	// the card names every folder of a row that has several
	for (const [key, row] of rows) {
		const all = paths.get(key) ?? [];
		if (all.length < 2) continue;
		row.folders =
			all.length > FOLDERS_MAX
				? [
						...all.slice(0, FOLDERS_MAX - 1),
						`and ${all.length - FOLDERS_MAX + 1} more`,
					]
				: all;
	}
	if (rows.size === 0) return failed("nothing");
	if (rows.size > ROWS_MAX) return failed("too-many");
	const at = await $.clock.now();
	const reply = await post($, rt, "list", { v: 1, items: [...rows.values()] });
	if (reply.why !== "ok")
		return failed(reply.status === 404 ? "neod-old" : reply.why);
	await $.store.set("list", { id: String(reply.data.id), at, items: held });
	// neod can only start the import of claude-mem's notes where it was told that there are some
	await tellNotes($, rt).catch(() => {});
	return answered({ ok: true, projects: rows.size });
}

/** Why nothing could be sent from here; empty where it could. */
async function whyNot($: Api): Promise<"" | "no-rules" | "blocked"> {
	if (await mayLeave($)) return "";
	return (await $.session.info()).dataRules === undefined
		? "no-rules"
		: "blocked";
}

/** What is left to the ask flow, which takes a confirmed list over first. */
export interface Rest {
	want: "check" | "status" | "import";
	/** Projects whose conversations failed before in this import. */
	skip: string[];
}

/** One request of the `neod` command, read from a file in its own folder. */
export async function runTool(
	$: Api,
	rt: Runtime,
	args: unknown,
): Promise<string | Rest> {
	try {
		const homes = await homesOf($);
		const file = String(args ?? "").trim();
		if (
			!homes.some((home) => inside(file, `${home}/${TOOL_FOLDER}`)) ||
			file.split("/").includes("..")
		)
			return "/neo-tool is what the neod command calls; run neod in a terminal.";
		const request = JSON.parse(await $.fs.read(file)) as {
			do?: unknown;
			folders?: unknown;
			items?: unknown;
			skip?: unknown;
		};
		const set = await $.env.get("CLAUDE_CONFIG_DIR");
		const under = set?.startsWith("/") ? [...homes, set] : homes;
		// nobody sits here: which data rules apply may take Claude Code a moment to say
		for (let tries = 0; tries < 100 && !(await mayLeave($)); tries++) {
			if ((await $.session.info()).dataRules !== undefined) break;
			await new Promise<void>((resolve) => {
				$.clock.after(100, resolve);
			});
		}
		if (request.do === "look") {
			const projects = await loadProjects($);
			const waiting = new Set(
				(await loadWaiting($))?.items.map((i) => normalPath(i.path)),
			);
			const rows = [];
			for (const folder of foldersOf(request.folders, under)) {
				const { roots, id, ...seen } = await lookAt($, projects, folder.path);
				rows.push({
					...seen,
					...(waiting.has(normalPath(folder.path)) ? { waiting: true } : {}),
				});
			}
			const cannot = await whyNot($);
			return answered({
				ok: true,
				folders: rows,
				...(cannot ? { cannot } : {}),
			});
		}
		const skip = Array.isArray(request.skip) ? request.skip.filter(text) : [];
		if (request.do === "status") return { want: "status", skip };
		// before `neod remove` takes the plugin away: the access ends in neod, so nothing that still runs can send
		if (request.do === "leave") {
			const reply = await post($, rt, "leave", { v: 1 });
			return reply.why === "ok" || reply.why === "refused"
				? answered({ ok: true })
				: failed(reply.why);
		}
		const cannot = await whyNot($);
		if (cannot) return failed(cannot);
		if (request.do === "propose")
			return await propose($, rt, foldersOf(request.items, under));
		if (request.do === "check") return { want: "check", skip };
		if (request.do === "import") return { want: "import", skip };
		return failed("unknown");
	} catch {
		return failed("error");
	}
}
