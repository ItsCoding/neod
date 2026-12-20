// The project's one repository setting (spec §3.2). `check` lists the tracked files that name a GitHub URL of this project with
// another slug (exit 1, one `file:line` each). `sync` rewrites those URLs to the slug in packages/shared/src/project.ts.
// The slug is read from that file with one regex (the `repo:` line), never imported, so this runs before anything is built.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SETTING_FILE = "packages/shared/src/project.ts";
/** The `repo:` line of PROJECT: the only place the slug is written in TypeScript. */
const REPO_LINE = /^\s*repo:\s*"([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)"/m;
/** Sample data, not references to the project: the click dummy and the design mocks name other repositories on purpose. */
const SAMPLE_PATHS = ["docs/design/"];

/** `github.com/<owner>/<name>` (also `github.com:<owner>/<name>.git`); the token after the owner is the name plus any suffix. */
const GITHUB = /(github\.com[/:])([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)/g;
/** `<owner>.github.io/<name>` (the docs site). */
const PAGES = /([A-Za-z0-9-]+)\.github\.io\/([A-Za-z0-9_.-]+)/g;

/** Splits a matched name into the repository name and what follows it (`.git`, a trailing dot). */
function splitName(token) {
	const name = token.replace(/\.git$/, "").replace(/\.+$/, "");
	return { name, rest: token.slice(name.length) };
}

export function readRepo(root) {
	const text = readFileSync(resolve(root, SETTING_FILE), "utf8");
	const match = REPO_LINE.exec(text);
	if (!match) throw new Error(`${SETTING_FILE}: no repo: "owner/name" line`);
	return match[1];
}

/** Whether an owner and a name are this project under another slug. */
function isForeign(owner, name, repo) {
	const [repoOwner, repoName] = repo.split("/");
	if (name.toLowerCase() !== repoName.toLowerCase()) return false;
	return owner.toLowerCase() !== repoOwner.toLowerCase();
}

/** The foreign slugs one line names, as { found, owner, name } for each. */
function foreignOnLine(line, repo) {
	const found = [];
	for (const m of line.matchAll(GITHUB)) {
		const { name } = splitName(m[3]);
		if (isForeign(m[2], name, repo)) found.push(`${m[2]}/${name}`);
	}
	for (const m of line.matchAll(PAGES)) {
		const { name } = splitName(m[2]);
		if (isForeign(m[1], name, repo)) found.push(`${m[1]}.github.io/${name}`);
	}
	return found;
}

function trackedFiles(root) {
	const out = execFileSync("git", ["ls-files", "-z"], {
		cwd: root,
		encoding: "utf8",
	});
	return out
		.split("\0")
		.filter((file) => file !== "")
		.filter((file) => !SAMPLE_PATHS.some((prefix) => file.startsWith(prefix)));
}

/** A text file (binary files have a NUL byte) read as a string, or null. */
function readText(root, file) {
	const buffer = readFileSync(resolve(root, file));
	return buffer.includes(0) ? null : buffer.toString("utf8");
}

/**
 * The tracked files that name another slug of this project: [{ file, line, found }], line numbers from 1. `root` is a git
 * checkout (the repository of this script by default).
 */
export function checkProject(root = defaultRoot()) {
	const repo = readRepo(root);
	const problems = [];
	for (const file of trackedFiles(root)) {
		const text = readText(root, file);
		if (text === null) continue;
		text.split("\n").forEach((line, index) => {
			for (const found of foreignOnLine(line, repo)) {
				problems.push({ file, line: index + 1, found });
			}
		});
	}
	return problems;
}

/** Rewrites the foreign slugs of the tracked files to the project's slug. Returns the files it changed. */
export function syncProject(root = defaultRoot()) {
	const repo = readRepo(root);
	const [owner, name] = repo.split("/");
	const changed = [];
	for (const file of trackedFiles(root)) {
		const text = readText(root, file);
		if (text === null || foreignOnLine(text, repo).length === 0) continue;
		const next = text
			.replace(GITHUB, (whole, prefix, repoOwner, token) => {
				const parts = splitName(token);
				if (!isForeign(repoOwner, parts.name, repo)) return whole;
				return `${prefix}${owner}/${name}${parts.rest}`;
			})
			.replace(PAGES, (whole, pagesOwner, token) => {
				const parts = splitName(token);
				if (!isForeign(pagesOwner, parts.name, repo)) return whole;
				return `${owner.toLowerCase()}.github.io/${name}${parts.rest}`;
			});
		if (next !== text) {
			writeFileSync(resolve(root, file), next);
			changed.push(file);
		}
	}
	return changed;
}

function defaultRoot() {
	return resolve(fileURLToPath(new URL("..", import.meta.url)));
}

// CLI: `node scripts/project.mjs check|sync [root]`.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [command, rootArg] = process.argv.slice(2);
	const root = rootArg ? resolve(rootArg) : defaultRoot();
	if (command === "check") {
		const problems = checkProject(root);
		for (const p of problems) {
			console.error(
				`${p.file}:${p.line}: names ${p.found}, not ${readRepo(root)}`,
			);
		}
		process.exitCode = problems.length === 0 ? 0 : 1;
	} else if (command === "sync") {
		for (const file of syncProject(root)) console.log(`synced ${file}`);
	} else {
		console.error("usage: node scripts/project.mjs check|sync [root]");
		process.exitCode = 2;
	}
}
