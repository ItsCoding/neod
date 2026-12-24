// What lies below a folder, as far as the rules need it: repositories of their own, links, and the files that hold secrets
// by their name. Read with `$.fs.list`, within limits; what is past them is said, and then counts as not looked at.
//
// The files of secrets are read for one thing: to cut what they hold out of what is about to be sent. Their text stays in
// memory for the sending that read it; nothing of it is kept, logged or sent.

import { isSecretFile } from "./memory-secrets.js";
import { type Api, inside, realPathOf } from "./state.js";

/** How deep and how much of a folder is looked at. */
const DEPTH_MAX = 16;
const ENTRIES_MAX = 100_000;
/** How many files of secrets are read, and how much of one and of all together. */
const FILES_MAX = 200;
const FILE_MAX = 256 * 1024;
const TOTAL_MAX = 4 * 1024 * 1024;

/** What is fetched or built and holds nothing anybody wrote: not looked into. */
const PASSED = new Set(
	".git node_modules .pnpm-store dist build target .next .nuxt .turbo .cache .gradle __pycache__ .venv venv Pods coverage".split(
		" ",
	),
);

export interface Tree {
	/** Folders below it that are repositories of their own. */
	repos: string[];
	/** Links below it, and where they lead. */
	links: { at: string; to: string }[];
	/** Files that hold secrets, by their name or by what they are a link to. */
	secrets: { path: string; size: number }[];
	/** False: there is more than is looked at, or a folder could not be read. */
	whole: boolean;
}

/** Whether the `.git` file of a folder makes it a working tree of the repository around `root`. */
async function worktreeOf($: Api, folder: string, root: string) {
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

export async function scanTree($: Api, root: string): Promise<Tree> {
	const tree: Tree = { repos: [], links: [], secrets: [], whole: true };
	// a folder that is not there holds nothing
	if (!(await $.fs.exists(root))) return tree;
	let left = ENTRIES_MAX;
	const queue: { folder: string; depth: number }[] = [
		{ folder: root, depth: 0 },
	];
	for (let next = queue.shift(); next; next = queue.shift()) {
		const { folder, depth } = next;
		let entries: Awaited<ReturnType<Api["fs"]["list"]>>;
		try {
			entries = await $.fs.list(folder);
		} catch {
			tree.whole = false;
			continue;
		}
		for (const entry of entries) {
			if (--left < 0) {
				tree.whole = false;
				return tree;
			}
			const path = `${folder.replace(/\/+$/, "")}/${entry.name}`;
			if (entry.name === ".git" && folder !== root) {
				if (entry.kind === "dir" || !(await worktreeOf($, folder, root)))
					tree.repos.push(folder);
				continue;
			}
			if (entry.isLink) {
				const to = await realPathOf($, path);
				tree.links.push({ at: path, to });
				if (isSecretFile(path) || isSecretFile(to))
					tree.secrets.push({ path: to, size: 0 });
			} else if (entry.kind === "file") {
				if (isSecretFile(path)) tree.secrets.push({ path, size: entry.size });
			} else if (entry.kind === "dir" && !PASSED.has(entry.name)) {
				if (depth >= DEPTH_MAX) tree.whole = false;
				else queue.push({ folder: path, depth: depth + 1 });
			}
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
	for (const entry of await $.fs.list(trees).catch(() => [])) {
		const file = (await read(`${trees}/${entry.name}/gitdir`)).trim();
		if (file.startsWith("/") && file.endsWith("/.git"))
			out.push(file.slice(0, -"/.git".length));
	}
	return out;
}

export interface SecretTexts {
	texts: string[];
	/** False: a file of secrets could not be read, or there is more than is looked at. */
	whole: boolean;
}

/** The files of secrets of a project's folders and of the working trees of its repository, read now. */
export async function secretsOf($: Api, roots: string[]): Promise<SecretTexts> {
	const folders = new Set(roots);
	for (const root of roots)
		for (const tree of await worktreesOf($, root)) folders.add(tree);
	// a folder inside another one is looked at with it
	const outer = [...folders].filter(
		(folder) => ![...folders].some((o) => o !== folder && inside(folder, o)),
	);
	const out: SecretTexts = { texts: [], whole: true };
	const files = new Set<string>();
	for (const folder of outer) {
		const tree = await scanTree($, folder);
		out.whole &&= tree.whole;
		for (const { path } of tree.secrets) files.add(path);
	}
	let total = 0;
	let read = 0;
	for (const path of files) {
		const found = await $.fs.stat(path, { resolve: true }).catch(() => null);
		// a link that leads nowhere, or to a folder, holds nothing
		if (found?.kind !== "file") continue;
		const size = found.size ?? 0;
		total += size;
		if (++read > FILES_MAX || size > FILE_MAX || total > TOTAL_MAX) {
			out.whole = false;
			continue;
		}
		try {
			const text = await $.fs.read(path);
			// a file of bytes cannot stand in a text as it is
			if (!text.includes("\u0000")) out.texts.push(text);
		} catch {
			out.whole = false;
		}
	}
	return out;
}
