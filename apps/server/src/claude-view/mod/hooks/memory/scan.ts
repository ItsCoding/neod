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

/** How deep and how much of a folder is looked at. */
const DEPTH_MAX = 16;
const ENTRIES_MAX = 100_000;
/** The same for a folder outside the project that a link in it leads to: only its files of secrets are looked for. */
const LINKED_DEPTH_MAX = 3;
const LINKED_ENTRIES_MAX = 3_000;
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
}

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
	limits = { depth: DEPTH_MAX, entries: ENTRIES_MAX },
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
	let left = limits.entries;
	const queue: { folder: string; depth: number; only?: "files" }[] = [
		{ folder: root, depth: 0 },
	];
	const note = (at: string, path: string) => {
		if (isSecretFile(at) || isSecretFile(path)) tree.secrets.push({ at, path });
		else if (isSettingsFile(at) || isSettingsFile(path))
			tree.settings.push({ at, path });
	};
	for (let next = 0; next < queue.length; next++) {
		const { folder, depth, only } = queue[next] as (typeof queue)[number];
		const entries = await listOf($, folder);
		if (folder !== root && isVenv(entries)) {
			tree.passed.push(folder);
			continue;
		}
		for (const entry of entries) {
			if (--left < 0) {
				tree.whole = false;
				return tree;
			}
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
				const to = await realPathOf($, path);
				tree.links.push({ at: path, to });
				note(path, to);
			} else if (entry.kind === "dir") {
				if (PASSED.has(entry.name)) {
					tree.passed.push(path);
					if (!CLOSED.has(entry.name))
						queue.push({ folder: path, depth: depth + 1, only: "files" });
				} else if (depth >= limits.depth) tree.whole = false;
				else queue.push({ folder: path, depth: depth + 1 });
			}
			// a pipe named `.env` is listed as neither: it is noted, and then found not to be readable
			else note(path, path);
		}
	}
	return tree;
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
export async function lookAround($: Api, roots: string[]): Promise<Look> {
	const folders = new Set(roots);
	for (const root of roots)
		for (const tree of await worktreesOf($, root)) folders.add(tree);
	// a folder inside another one is looked at with it
	const outer = [...folders].filter(
		(folder) => ![...folders].some((o) => o !== folder && inside(folder, o)),
	);
	const look: Look = { trees: [], texts: [], unread: [] };
	const seen = new Set<string>();
	for (const folder of outer) {
		const real = await realPathOf($, folder);
		if (seen.has(real)) continue;
		seen.add(real);
		look.trees.push(await scanTree($, real));
	}
	// a folder of settings kept elsewhere and linked into the project: programs of the project read it
	const linked: Tree[] = [];
	for (const { to } of look.trees.flatMap((tree) => tree.links)) {
		if (
			linked.length >= 20 ||
			outer.some((o) => inside(to, o) || inside(o, to))
		)
			continue;
		if (seen.has(to) || parentOf(to) === "/") continue;
		seen.add(to);
		const found = await $.fs.stat(to, { resolve: true }).catch(() => null);
		if (found?.kind === "dir")
			linked.push(
				await scanTree($, to, {
					depth: LINKED_DEPTH_MAX,
					entries: LINKED_ENTRIES_MAX,
				}),
			);
	}
	await readSecrets($, [...look.trees, ...linked], look);
	return look;
}

/**
 * The files of secrets of another place this conversation has to do with (another project of this computer, a folder a command
 * reached): what they hold is cut as well. Quick, and what cannot be read there holds nothing up.
 */
export async function secretsNear($: Api, tree: Tree): Promise<SecretText[]> {
	const look: Look = { trees: [], texts: [], unread: [] };
	await readSecrets($, [tree], look);
	return look.texts;
}

/** Where such files are in that place. */
export async function treeNear($: Api, folder: string): Promise<Tree> {
	return scanTree($, await realPathOf($, folder), {
		depth: LINKED_DEPTH_MAX,
		entries: LINKED_ENTRIES_MAX,
	});
}
