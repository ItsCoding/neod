// What lies below a folder, as far as the rules need it: repositories of their own, links, and the files that hold secrets
// by their name. Read with `$.fs.list`, within limits; what is past them is said, and then counts as not looked at.

import { isSecretFile } from "./memory-secrets.js";
import { type Api, inside, realPathOf } from "./state.js";

/** How deep and how much of a folder is looked at. */
const DEPTH_MAX = 16;
const ENTRIES_MAX = 30_000;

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
