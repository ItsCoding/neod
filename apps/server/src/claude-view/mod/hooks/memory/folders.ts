// Whether a folder still is what an answer was given for. A path alone says little: another project may stand there a month later,
// and the transcripts of both lie in one folder. So for every path a session was started in, this computer keeps what stood there
// when it was last looked at, and since when it is the same thing. In doubt it is not the same.

import { cleanRemote } from "./memory-rows.js";
import {
	type Api,
	homesOf,
	inside,
	normalPath,
	parentOf,
	updateStored,
} from "./state.js";

/** What a folder is known by. It stays on this computer. */
export interface Mark {
	/** The address of the repository's `origin`, without a user or a password in it. */
	origin?: string;
	/** The commit it was at. */
	head?: string;
	/** Files that lie in it, those changed longest ago: name, size and time of the last change. */
	files: [string, number, number][];
	/** What lies directly in it, and how much. */
	names: string[];
	count: number;
}

export interface Place {
	mark: Mark;
	/** The folder came to its project then, perhaps as something else before: nothing older is ever sent. */
	since?: number;
}
export type Places = Record<string, Place>;

/** What stands at a folder now. */
export interface Seen {
	mark: Mark;
	/** Size and time of every file that was looked at. */
	files: Map<string, string>;
	/** git's own log of the commits it was at. */
	log: string;
	/** When its repository was made: its first commit, or git's files where nothing is committed. */
	made?: number;
	/** What is there and cannot be read: nobody can say what the folder is. */
	unread?: string;
}

/**
 * `other`: surely another project (two addresses). `doubt`: perhaps another one. `gone`: nothing stands there any more, or a
 * folder that is empty now. Only `same` lets anything leave.
 */
export type Standing = "same" | "other" | "doubt" | "gone";

const NONE: Mark = { files: [], names: [], count: 0 };
const isNone = (mark: Mark) =>
	mark.count === 0 && mark.origin === undefined && mark.head === undefined;

const MARK_FILES = 40;
const MARK_NAMES = 100;
/** Folders are looked into until this many files are known, and no more than this many folders. */
const ENOUGH = 10;
const FOLDERS = 40;
/** The line git writes for the first commit of a repository made here, with its time. */
const FIRST_COMMIT = /^0+ [0-9a-f]+ .*> (\d+) [-+]\d{4}\tcommit \(initial\)/;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** What programs write again and again. */
const MADE = new Set(
	".git node_modules .venv venv __pycache__ dist build target .next .cache coverage".split(
		" ",
	),
);

/** The files near the top of a folder, and those in the folders of the files it was known by. Null: it cannot be listed. */
async function filesOf(
	$: Api,
	root: string,
	known: Mark | undefined,
): Promise<{ names: string[]; files: Map<string, string> } | null> {
	const files = new Map<string, string>();
	let names: string[] = [];
	const queue = [""];
	const wanted = new Set(
		(known?.files ?? []).map(([name]) =>
			name.slice(0, Math.max(0, name.lastIndexOf("/"))),
		),
	);
	const listed = new Set<string>();
	const look = async (below: string): Promise<boolean> => {
		listed.add(below);
		const entries = await $.fs
			.list(below === "" ? root : `${root}/${below}`)
			.catch(() => null);
		if (entries === null) return false;
		if (below === "")
			names = entries.map(({ name }) => name).filter((n) => n !== ".git");
		for (const { name, kind, size, mtimeMs } of entries) {
			const path = below === "" ? name : `${below}/${name}`;
			if (kind === "file" && name !== ".git")
				files.set(path, `${size} ${mtimeMs}`);
			else if (kind === "dir" && !MADE.has(name)) queue.push(path);
		}
		return true;
	};
	for (let i = 0; i < queue.length && i < FOLDERS; i++) {
		if (i > 0 && files.size >= ENOUGH) break;
		if (!(await look(queue[i] as string)) && i === 0) return null;
	}
	for (const below of wanted) if (!listed.has(below)) await look(below);
	return { names, files };
}

/** Null: nothing stands there. `known`: what it was known by, to look at the same files again. */
export async function seenAt(
	$: Api,
	root: string,
	known: Mark | undefined,
): Promise<Seen | null> {
	const homes = await homesOf($);
	const found = await filesOf($, root, known);
	if (found === null)
		return (await $.fs.exists(root).catch(() => true))
			? { mark: NONE, files: new Map(), log: "", unread: root }
			: null;
	const { files } = found;
	const mark: Mark = {
		files: [...files]
			.map(([name, is]): [string, number, number] => {
				const [size = 0, time = 0] = is.split(" ").map(Number);
				return [name, size, time];
			})
			.sort((a, b) => a[2] - b[2] || (a[0] < b[0] ? -1 : 1))
			.slice(0, MARK_FILES),
		names: found.names.sort().slice(0, MARK_NAMES),
		count: found.names.length,
	};
	const read = (path: string) => $.fs.read(path).catch(() => "");
	const from = (path: string, folder: string) =>
		normalPath(/^(?:\/|[A-Za-z]:)/.test(path) ? path : `${folder}/${path}`);
	let top = normalPath(root);
	while (!(await $.fs.exists(`${top}/.git`).catch(() => false))) {
		const up = parentOf(top);
		if (up === "/" || up === top || homes.some((home) => inside(home, up)))
			return { mark, files, log: "" };
		top = up;
	}
	const linked = /^gitdir:\s*(.+?)\s*$/m.exec(await read(`${top}/.git`))?.[1];
	const git = linked ? from(linked, top) : `${top}/.git`;
	const shared = (await read(`${git}/commondir`)).trim();
	const common = shared ? from(shared, git) : git;
	const settings = `${common}/config`;
	const config = await $.fs.read(settings).catch(() => null);
	if (config === null && (await $.fs.exists(settings).catch(() => true)))
		return { mark, files, log: "", unread: settings };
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
	const logs = [await read(`${git}/logs/HEAD`)];
	if (common !== git) logs.push(await read(`${common}/logs/HEAD`));
	const log = logs.join("\n");
	const first = FIRST_COMMIT.exec(log)?.[1];
	// a second counts to its end, as git writes no smaller part
	let made = first === undefined ? undefined : (Number(first) + 1) * 1_000;
	if (log.trim() === "" && mark.head === undefined)
		made = (await $.fs.list(git).catch(() => [])).find(
			({ name }) => name === "HEAD",
		)?.mtimeMs;
	return { mark, files, log, ...(made === undefined ? {} : { made }) };
}

/**
 * What stands at a folder now, against what it was known by. An address or a commit counts where there is one. Without, at least
 * half of the files it was known by must be there unchanged. `here`: the asking session is at work in the folder. What it changes
 * there is what the answer was for, so for it alone the same names are enough, or a repository made since it `started`.
 */
export function standingOf(
	was: Mark,
	now: Seen | null,
	{ here, started }: { here: boolean; started: number },
): Standing {
	if (now === null) return "gone";
	const { mark } = now;
	if (isNone(mark)) return isNone(was) ? "same" : "gone";
	if (was.origin !== undefined) {
		if (mark.origin === was.origin) return "same";
		return mark.origin === undefined ? "doubt" : "other";
	}
	// one equal file is no proof where git can say it
	if (was.head !== undefined)
		return mark.head === was.head || now.log.includes(was.head)
			? "same"
			: "doubt";
	const names =
		was.count === mark.count &&
		was.names.every((name, i) => name === mark.names[i]);
	if (here && (isNone(was) || names || (now.made ?? 0) >= started))
		return "same";
	const left = was.files.filter(
		([name, size, time]) => now.files.get(name) === `${size} ${time}`,
	).length;
	return left > 0 && left * 2 >= was.files.length ? "same" : "doubt";
}

const isObject = (value: unknown): value is Places =>
	value !== null && typeof value === "object" && !Array.isArray(value);

export async function loadPlaces($: Api): Promise<Places> {
	const places = await $.store.get("places");
	return isObject(places) ? places : {};
}

export async function updatePlaces(
	$: Api,
	change: (places: Places) => void,
): Promise<void> {
	await updateStored($, "places", (held) => {
		change(held as Places);
	});
}

/** What stands at these folders now; `same` ones are known by that from now on. */
export async function lookAtPlaces(
	$: Api,
	roots: readonly string[],
	/** Whether the asking session is at work in it, and since when that runs. */
	here: (root: string) => boolean,
	started: number,
): Promise<{ standing: Map<string, Standing>; unread?: string }> {
	const places = await loadPlaces($);
	const standing = new Map<string, Standing>();
	const marks = new Map<string, Mark>();
	for (const root of roots) {
		const was = places[root];
		const now = await seenAt($, root, was?.mark);
		if (now?.unread !== undefined) return { standing, unread: now.unread };
		const is = was
			? standingOf(was.mark, now, { here: here(root), started })
			: "doubt";
		standing.set(root, is);
		const mark = now?.mark ?? NONE;
		if (is === "same" && JSON.stringify(mark) !== JSON.stringify(was?.mark))
			marks.set(root, mark);
	}
	if (marks.size > 0)
		await updatePlaces($, (all) => {
			for (const [root, mark] of marks) {
				const have = all[root];
				// noted anew by another session meanwhile: that one knows better
				if (
					have &&
					JSON.stringify(have.mark) === JSON.stringify(places[root]?.mark)
				)
					have.mark = mark;
			}
		});
	return { standing };
}

/** Before when nothing of a folder is sent, as something else stood there; 0: never. */
export function floorOf(places: Places, folder: string): number {
	let floor = 0;
	for (const [root, { since = 0 }] of Object.entries(places))
		if (since > floor && inside(folder, root)) floor = since;
	return floor;
}

export const markOf = (now: Seen | null): Mark => now?.mark ?? NONE;
