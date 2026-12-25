// What lies below a project's folders, as far as the gate needs it: repositories of their own, links, and the files that hold
// secrets by their name. Read with `$.fs.list`, within limits.
//
// The files of secrets are read for one thing: to cut what they hold out of what is about to be sent. Their text stays in
// memory for the sending that read it; nothing of it is kept, logged or sent.

import {
	isEnvFile,
	isSecretFile,
	isSettingsFile,
	secretRank,
} from "./memory-secrets.js";
import type { SecretText } from "./memory-values.js";
import { type Api, inside, parentOf, realPathOf } from "./state.js";

interface Limits {
	/** How many folders are opened, and how many names are read in them. */
	folders: number;
	names: number;
	/** After this long it stops as well. */
	ms: number;
}
/** All of a project: at the first look, and of a large one once in a while. */
const ALL: Limits = { folders: 60_000, names: 1_500_000, ms: 30_000 };
/** What is seen anew at each look; a project with more than this is a large one. */
const FIRST: Limits = { folders: 3_000, names: 300_000, ms: 5_000 };
/** Another place this conversation has to do with, and what a command goes through below a folder of fetched things. */
const NEAR: Limits = { folders: 5_000, names: 300_000, ms: 3_000 };
/** For how long what the last whole look at a large project found is remembered. */
const REMEMBER_MS = 600_000;
/** A folder with more names than this is one of data: what lies in its folders is looked at after everything else. */
const FULL = 1_000;
/** Folders with what others wrote: last as well. */
const LAST = new Set("vendor bower_components third_party".split(" "));

/** How many linked folders outside the project are looked at. */
const LINKED_MAX = 20;

/** How many files of secrets are read, how much of one, and of all together; `.env` files come first and may be larger. */
const FILES_MAX = 200;
const FILE_MAX = 256 * 1024;
const ENV_MAX = 2 * 1024 * 1024;
const TOTAL_MAX = 4 * 1024 * 1024;

/** What is fetched or built and holds nothing anybody wrote: only its first level is looked at, for a `.env` put there. */
const PASSED = new Set(
	"node_modules .pnpm-store dist build target .next .nuxt .turbo .cache .gradle __pycache__ .venv venv Pods coverage".split(
		" ",
	),
);
/** Of these not even that. */
const CLOSED = new Set("node_modules .pnpm-store __pycache__".split(" "));

export interface SecretPlace {
	/** Where it stands in the project, which may be a link. */
	at: string;
	/** Where it is. */
	path: string;
}

export interface Tree {
	root: string;
	/** Folders below it that are repositories of their own. */
	repos: string[];
	/** Links below it, and where they lead. */
	links: { at: string; to: string }[];
	/** Files that hold secrets, by their name or by what they are a link to. */
	secrets: SecretPlace[];
	/** Settings files, which may hold some. */
	settings: SecretPlace[];
	/** Folders that were not looked into. */
	passed: string[];
	/** False: there is more than is looked at. */
	whole: boolean;
	/** There is more than can be looked at each time. */
	large?: boolean;
}

/** What the last whole look at a large project found, by its folder; in memory only, places and never contents. */
export type Remembered = Map<string, { at: number; tree: Tree }>;

/** Whether the `.git` file of a folder makes it a working tree of the repository around `root`. */
export async function worktreeOf($: Api, folder: string, root: string) {
	const text = await $.fs.read(`${folder}/.git`).catch(() => "");
	const target = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
	return (
		target !== undefined &&
		inside(
			target.startsWith("/") ? target : `${folder}/${target}`,
			`${root}/.git/worktrees`,
		)
	);
}

type Entries = Awaited<ReturnType<Api["fs"]["list"]>>;
// (function declarations: the engine follows `$` across files into these only)
async function listOf($: Api, folder: string): Promise<Entries> {
	// a folder that cannot be read by us cannot be read by the owner's commands either
	return $.fs.list(folder).catch(() => []);
}

/** Whether a folder is a virtual environment of Python, whatever its name (`env`, `.env`): it holds programs. */
const isVenv = (entries: Entries) =>
	entries.some((entry) => entry.name === "pyvenv.cfg");

export async function scanTree(
	$: Api,
	root: string,
	limits: Limits = NEAR,
): Promise<Tree> {
	const tree: Tree = {
		root,
		repos: [],
		links: [],
		secrets: [],
		settings: [],
		passed: [],
		whole: true,
	};
	const began = await $.clock.now();
	const until = began + limits.ms;
	let folders = 0;
	let names = 0;
	type Next = { folder: string; only?: "files" };
	// level by level, so that what lies near the top is found whatever lies below; full folders after all others
	const queue: Next[] = [{ folder: root }];
	const last: Next[] = [];
	const note = (at: string, path: string) => {
		if (isSecretFile(at) || isSecretFile(path)) tree.secrets.push({ at, path });
		else if (isSettingsFile(at) || isSettingsFile(path))
			tree.settings.push({ at, path });
	};
	for (let next = 0; next < queue.length + last.length; next++) {
		const late = next >= queue.length;
		if (
			++folders > limits.folders ||
			names > limits.names ||
			(folders % 200 === 0 && (await $.clock.now()) > until)
		) {
			tree.whole = false;
			return tree;
		}
		const { folder, only } = (
			late ? last[next - queue.length] : queue[next]
		) as Next;
		const entries = await listOf($, folder);
		names += entries.length;
		if (folder !== root && isVenv(entries)) {
			tree.passed.push(folder);
			continue;
		}
		const below = late || entries.length > FULL ? last : queue;
		for (const entry of entries) {
			const path = `${folder.replace(/\/+$/, "")}/${entry.name}`;
			if (only) {
				if (entry.kind === "file") note(path, path);
				continue;
			}
			if (entry.name === ".git") {
				if (
					folder !== root &&
					(entry.kind === "dir" || !(await worktreeOf($, folder, root)))
				)
					tree.repos.push(folder);
				continue;
			}
			if (entry.isLink) {
				// (each one is a question of its own)
				folders++;
				const to = await realPathOf($, path);
				tree.links.push({ at: path, to });
				note(path, to);
			} else if (entry.kind === "dir") {
				if (PASSED.has(entry.name)) {
					tree.passed.push(path);
					if (!CLOSED.has(entry.name))
						below.push({ folder: path, only: "files" });
				} else (LAST.has(entry.name) ? last : below).push({ folder: path });
			}
			// a pipe named `.env` is listed as neither: it is noted, and then found not to be readable
			else note(path, path);
		}
	}
	tree.large =
		folders > FIRST.folders ||
		names > FIRST.names ||
		(await $.clock.now()) - began > FIRST.ms;
	return tree;
}

/** A project's tree as it is now; of a large one the places near the top, with what the last look at all of it found. */
async function treeOf(
	$: Api,
	root: string,
	remembered: Remembered,
): Promise<Tree> {
	const now = await $.clock.now();
	const known = remembered.get(root);
	if (!known || now - known.at > REMEMBER_MS) {
		const tree = await scanTree($, root, ALL);
		if (tree.whole && !tree.large) remembered.delete(root);
		else remembered.set(root, { at: now, tree });
		return tree;
	}
	const first = await scanTree($, root, FIRST);
	if (first.whole) {
		remembered.delete(root);
		return first;
	}
	const { tree } = known;
	const both = <T extends { at: string }>(a: T[], b: T[]) => [
		...new Map([...a, ...b].map((one) => [one.at, one])).values(),
	];
	return {
		root,
		repos: [...new Set([...tree.repos, ...first.repos])],
		links: both(tree.links, first.links),
		secrets: both(tree.secrets, first.secrets),
		settings: both(tree.settings, first.settings),
		passed: [...new Set([...tree.passed, ...first.passed])],
		whole: tree.whole,
	};
}

/** The main folder and the working trees of the repository `root` belongs to, as git's own files name them. */
async function worktreesOf($: Api, root: string): Promise<string[]> {
	const read = (path: string) => $.fs.read(path).catch(() => "");
	const linked = /^gitdir:\s*(.+?)\s*$/m.exec(await read(`${root}/.git`))?.[1];
	// a linked working tree names its place in the main repository's `.git/worktrees`
	const main = linked
		? /^(.*)\/\.git\/worktrees\/[^/]+\/?$/.exec(
				linked.startsWith("/") ? linked : `${root}/${linked}`,
			)?.[1]
		: root;
	if (main === undefined) return [];
	const out = [main];
	const trees = `${main}/.git/worktrees`;
	for (const entry of await listOf($, trees)) {
		const file = (await read(`${trees}/${entry.name}/gitdir`)).trim();
		if (file.startsWith("/") && file.endsWith("/.git"))
			out.push(file.slice(0, -"/.git".length));
	}
	return out;
}

/** What is known of a project's folders for one sending. */
export interface Look {
	trees: Tree[];
	texts: SecretText[];
	/** `.env` files that are there and could not be read: nothing of the project is sent while there is one. */
	unread: string[];
	/** False: the project is larger than is looked at, so a file of secrets in it may not have been found. */
	whole: boolean;
}

const TEMPLATES = /\.(?:example|sample|template|tmpl|dist|defaults?|schema)$/i;

/** The bytes of a file as text: also what PowerShell writes (UTF-16). Null: no text; a `.env` is always one. */
function textOf(bytes: Uint8Array, env: boolean): string | null {
	const [a, b] = bytes;
	const zero = (from: number) => {
		let count = 0;
		for (let i = from; i < Math.min(bytes.length, 400); i += 2)
			if (bytes[i] === 0) count++;
		return count * 4 > Math.min(bytes.length, 400);
	};
	if ((a === 0xff && b === 0xfe) || zero(1))
		return new TextDecoder("utf-16le").decode(bytes);
	if ((a === 0xfe && b === 0xff) || zero(0)) {
		const turned = bytes.slice(0, bytes.length - (bytes.length % 2));
		for (let i = 0; i + 1 < turned.length; i += 2)
			[turned[i], turned[i + 1]] = [turned[i + 1] ?? 0, turned[i] ?? 0];
		return new TextDecoder("utf-16le").decode(turned);
	}
	const text = new TextDecoder().decode(bytes);
	if (!text.includes("\u0000")) return text;
	return env ? text.replaceAll("\u0000", "\n") : null;
}

const decode64 = (text: string): Uint8Array =>
	(
		Uint8Array as unknown as { fromBase64: (s: string) => Uint8Array }
	).fromBase64(text);

/** Reads the files of secrets found, those that matter most first. */
async function readSecrets($: Api, trees: readonly Tree[], look: Look) {
	const files = new Map<string, { settings: boolean; env: boolean }>();
	for (const tree of trees) {
		for (const { at, path } of tree.secrets)
			files.set(path, {
				settings: false,
				env:
					files.get(path)?.env === true ||
					((isEnvFile(at) || isEnvFile(path)) &&
						!TEMPLATES.test(at) &&
						!TEMPLATES.test(path)),
			});
		for (const { path } of tree.settings)
			if (!files.has(path)) files.set(path, { settings: true, env: false });
	}
	const order = [...files].sort(
		([a, x], [b, y]) =>
			Number(y.env) - Number(x.env) ||
			Number(x.settings) - Number(y.settings) ||
			secretRank(a) - secretRank(b),
	);
	let total = 0;
	let count = 0;
	for (const [path, { settings, env }] of order) {
		const found = await $.fs.stat(path, { resolve: true }).catch(() => null);
		// a link that leads nowhere, a file that went meanwhile
		if (found === null && !(await $.fs.exists(path).catch(() => false)))
			continue;
		// a folder is no file, whatever its name
		if (found?.kind === "dir") continue;
		const size = found?.size ?? 0;
		const readable =
			found?.kind === "file" && size <= (env ? ENV_MAX : FILE_MAX);
		if (!env && (count >= FILES_MAX || total + size > TOTAL_MAX || !readable))
			// its values are then found by their shape and name only
			continue;
		if (!readable) {
			look.unread.push(path);
			continue;
		}
		if (size === 0) continue;
		try {
			const { base64 } = await $.fs.read(path, {
				as: "bytes",
				offset: 0,
				length: size,
			});
			const text = textOf(decode64(base64), env);
			if (text !== null) look.texts.push({ text, path, settings });
			count++;
			total += size;
		} catch {
			if (env && (await $.fs.exists(path).catch(() => true)))
				look.unread.push(path);
		}
	}
}

/** Looks at a project's folders and the other working trees of its repository, now. */
export async function lookAround(
	$: Api,
	roots: string[],
	remembered: Remembered,
): Promise<Look> {
	const folders = new Set(roots);
	for (const root of roots)
		for (const tree of await worktreesOf($, root)) folders.add(tree);
	// a folder inside another one is looked at with it
	const outer = [...folders].filter(
		(folder) => ![...folders].some((o) => o !== folder && inside(folder, o)),
	);
	const look: Look = { trees: [], texts: [], unread: [], whole: true };
	const seen = new Set<string>();
	for (const folder of outer) {
		const real = await realPathOf($, folder);
		if (seen.has(real)) continue;
		seen.add(real);
		const tree = await treeOf($, real, remembered);
		look.trees.push(tree);
		look.whole &&= tree.whole;
	}
	// a folder of settings kept elsewhere and linked into the project: programs of the project read it
	const linked: Tree[] = [];
	for (const { to } of look.trees.flatMap((tree) => tree.links)) {
		if (outer.some((o) => inside(to, o) || inside(o, to))) continue;
		if (seen.has(to) || parentOf(to) === "/") continue;
		seen.add(to);
		const found = await $.fs.stat(to, { resolve: true }).catch(() => null);
		if (found?.kind !== "dir") continue;
		if (linked.length >= LINKED_MAX) {
			look.whole = false;
			break;
		}
		const tree = await scanTree($, to);
		linked.push(tree);
		look.whole &&= tree.whole;
	}
	await readSecrets($, [...look.trees, ...linked], look);
	return look;
}

/**
 * The files of secrets of another place this conversation has to do with (another project of this computer, a folder a command
 * reached): what they hold is cut as well. Quick, and what cannot be read there holds nothing up.
 */
export async function secretsNear($: Api, tree: Tree): Promise<SecretText[]> {
	const look: Look = { trees: [], texts: [], unread: [], whole: true };
	await readSecrets($, [tree], look);
	return look.texts;
}

/** Where such files are in that place. */
export async function treeNear($: Api, folder: string): Promise<Tree> {
	return scanTree($, await realPathOf($, folder));
}
