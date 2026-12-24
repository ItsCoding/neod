// The snapshots of a stack's files (docs/stack-files.md): what a deploy commits, what the Files tab compares the folder
// with, what a rollback restores, and how old snapshots are dropped. The commits live in an internal bare repository per
// stack (`files-repo.ts`); the folder is never trusted (`files-set.ts`).
//
// Restore never follows a link. Every parent of a path is looked at from the project folder down with `lstat` before the
// first change (a link, or a file where a folder belongs, refuses the whole restore), and every write goes to a new file
// in the parent, opened with `O_CREAT | O_EXCL | O_NOFOLLOW` through folders opened one step at a time, and is renamed over
// the name.

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
	constants as C,
	lstat,
	open,
	readFile,
	readlink,
	realpath,
	rename,
	rmdir,
	unlink,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	FILES,
	type FilesDiff,
	type FilesRestorePlan,
	type FilesStatus,
	NeoError,
	STACK_FILES,
	type StackFilesChange,
	type StackFilesChanged,
} from "@neo/shared";
import { DirChain, openRoot, TreeWriter } from "../files/tree.js";
import { type FilesGitExec, FilesRepo } from "./files-repo.js";
import {
	type SnapshotFile,
	type SnapshotRules,
	snapshotSet,
} from "./files-set.js";

export interface StackFilesOptions {
	/** `NEO_STACKS_STATE`: the repository of a stack is `<stateRoot>/<id>/files.git`. */
	stateRoot: string;
	clock(): number;
	exec?: FilesGitExec;
	/** Another layout for the repository of an id (image projects: `<stateRoot>/.images/<id>/files.git`). */
	repoDir?(id: string): string;
}

export interface SnapshotInput {
	id: string;
	/** The folder whose files are committed. */
	dir: string;
	rev: number;
	/** Relative paths inside the folder that are live data (bind-mount sources). */
	excludePaths: string[];
	rules?: Partial<SnapshotRules>;
	previousCommit: string | null;
	/** The ref of the commit: `refs/neo/r<rev>` by default. */
	refName?: string;
	/** The first line of the commit's message: `r<rev>` by default (an app's snapshots say why they were taken). */
	label?: string;
}

export interface SnapshotResult {
	commit: string | null;
	changed: StackFilesChanged | null;
	/** Why there is no commit. */
	note: string | null;
	notVersioned: string[];
}

export interface RestoreInput {
	id: string;
	dir: string;
	rev: number;
	/** The commit of the revision to go back to; null when it has none. */
	targetCommit: string | null;
	/** Paths that are live data now, as well as at the target's own commit. */
	currentExclude: string[];
}

/** The top-level names that are never versioned in a stack's folder: the Compose tab and the Environment tab own them. */
const ALWAYS_EXCLUDE = ["compose.yaml", ".env"];
const NOT_VERSIONED = "Files are left as they are";

type TreeEntry = { oid: string; size: number; executable: boolean };

const code = (error: unknown) =>
	(error as NodeJS.ErrnoException | undefined)?.code;
const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

const under = (path: string, roots: string[]) =>
	roots.some((r) => r === "." || path === r || path.startsWith(`${r}/`));

/** `r<rev>`, a blank line and one `x <JSON string>` line per path that was live data at this revision. */
function commitMessage(label: string, excluded: string[]): string {
	return excluded.length === 0
		? label
		: `${label}\n\n${excluded.map((path) => `x ${JSON.stringify(path)}`).join("\n")}`;
}

/** The paths of the `x` lines of a commit message. */
export function excludedOf(text: string): string[] {
	const at = text.indexOf("\n\n");
	if (at < 0) return [];
	const out: string[] = [];
	for (const line of text.slice(at + 2).split("\n")) {
		if (!line.startsWith("x ")) continue;
		try {
			const value: unknown = JSON.parse(line.slice(2));
			if (typeof value === "string" && value !== "") out.push(value);
		} catch {
			// not one of ours
		}
	}
	return out;
}

/** What differs between `files` (as they are) and `tree` (as they were): by path. */
function compare(
	files: Map<string, TreeEntry>,
	tree: Map<string, TreeEntry>,
): { added: string[]; modified: string[]; deleted: string[] } {
	const added: string[] = [];
	const modified: string[] = [];
	const deleted: string[] = [];
	for (const [path, now] of files) {
		const then = tree.get(path);
		if (!then) added.push(path);
		else if (then.oid !== now.oid || then.executable !== now.executable) {
			modified.push(path);
		}
	}
	for (const path of tree.keys()) if (!files.has(path)) deleted.push(path);
	const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	return {
		added: added.sort(byPath),
		modified: modified.sort(byPath),
		deleted: deleted.sort(byPath),
	};
}

const asMap = (files: SnapshotFile[]): Map<string, TreeEntry> =>
	new Map(
		files.map((f) => [
			f.path,
			{ oid: f.oid, size: f.size, executable: f.executable },
		]),
	);

export class StackFiles {
	readonly #o: StackFilesOptions;
	readonly #locks = new Map<string, Promise<unknown>>();

	constructor(options: StackFilesOptions) {
		this.#o = options;
	}

	#gitDir(id: string): string {
		return this.#o.repoDir
			? this.#o.repoDir(id)
			: join(this.#o.stateRoot, id, "files.git");
	}

	#repo(id: string, workTree?: string): FilesRepo {
		const gitDir = this.#gitDir(id);
		const home = dirname(gitDir);
		return new FilesRepo({
			gitDir,
			workTree: workTree ?? home,
			home,
			indexFile: join(home, "files.index"),
			clock: this.#o.clock,
			...(this.#o.exec ? { exec: this.#o.exec } : {}),
		});
	}

	/** One change of a repository at a time (the commit uses one index file). */
	async #serial<T>(id: string, run: () => Promise<T>): Promise<T> {
		const key = this.#gitDir(id);
		const before = this.#locks.get(key) ?? Promise.resolve();
		const next = before.then(run, run);
		const settled = next.catch(() => {});
		this.#locks.set(key, settled);
		try {
			return await next;
		} finally {
			if (this.#locks.get(key) === settled) this.#locks.delete(key);
		}
	}

	/** The commit paths of `ids` whose files are not the same as `tree`'s. */
	#rules(
		excludePaths: string[],
		over: Partial<SnapshotRules> = {},
	): SnapshotRules {
		return {
			alwaysExclude: ALWAYS_EXCLUDE,
			excludePaths,
			maxBytes: STACK_FILES.SNAPSHOT_MAX_BYTES,
			...over,
		};
	}

	/**
	 * Commits the files of a folder as `refs/neo/r<rev>` and says what changed against `previousCommit`. It never throws: a
	 * set that cannot be taken (too large, unreadable) or a git failure is the `note`, and the deploy goes on.
	 */
	async snapshot(input: SnapshotInput): Promise<SnapshotResult> {
		try {
			const set = await snapshotSet(
				input.dir,
				this.#rules(input.excludePaths, input.rules),
			);
			if (!set.ok) {
				return {
					commit: null,
					changed: null,
					note: set.reason,
					notVersioned: [],
				};
			}
			return await this.#serial(input.id, async () => {
				const repo = this.#repo(input.id, input.dir);
				await repo.ensure();
				const commit = await repo.commit(
					set.files,
					commitMessage(input.label ?? `r${input.rev}`, input.excludePaths),
					input.refName ?? `refs/neo/r${input.rev}`,
				);
				let before = new Map<string, TreeEntry>();
				if (input.previousCommit) {
					try {
						before = await repo.listTree(input.previousCommit);
					} catch {
						// the earlier snapshot is gone: everything counts as new
					}
				}
				return {
					commit,
					changed: changes(asMap(set.files), before),
					note: null,
					notVersioned: set.notVersioned,
				};
			});
		} catch (error) {
			return {
				commit: null,
				changed: null,
				note: message(error),
				notVersioned: [],
			};
		}
	}

	/** The folder against the deployed revision's snapshot. */
	async status(input: {
		id: string;
		dir: string;
		deployedRev: number | null;
		deployedCommit: string | null;
		excludePaths: string[];
		/** The rules the snapshot was taken under, when they are not a stack's (an image project leaves nothing out). */
		rules?: Partial<SnapshotRules>;
	}): Promise<FilesStatus> {
		const base = {
			deployedRev: input.deployedRev,
			changed: 0,
			paths: [] as string[],
		};
		if (input.deployedCommit === null) {
			return { state: "none", ...base, note: null };
		}
		const set = await snapshotSet(
			input.dir,
			this.#rules(input.excludePaths, input.rules),
		);
		if (!set.ok) return { state: "unavailable", ...base, note: set.reason };
		let tree: Map<string, TreeEntry>;
		try {
			tree = await this.#repo(input.id, input.dir).listTree(
				input.deployedCommit,
			);
		} catch (error) {
			return {
				state: "unavailable",
				...base,
				note: `The saved files cannot be read: ${message(error)}`,
			};
		}
		const diff = compare(asMap(set.files), tree);
		const paths = [...diff.added, ...diff.modified, ...diff.deleted].sort();
		return {
			state: paths.length === 0 ? "clean" : "changed",
			deployedRev: input.deployedRev,
			changed: paths.length,
			paths: paths.slice(0, 50),
			note: null,
		};
	}

	/** One file of a revision against the same file in the one before it. NOT_FOUND when it did not change there. */
	async diff(input: {
		id: string;
		commit: string;
		previousCommit: string | null;
		path: string;
	}): Promise<FilesDiff> {
		const repo = this.#repo(input.id);
		const tree = await repo.listTree(input.commit);
		let before = new Map<string, TreeEntry>();
		if (input.previousCommit) {
			try {
				before = await repo.listTree(input.previousCommit);
			} catch {
				// the earlier snapshot is gone: the file counts as added
			}
		}
		const now = tree.get(input.path);
		const then = before.get(input.path);
		if (
			(!now && !then) ||
			(now &&
				then &&
				now.oid === then.oid &&
				now.executable === then.executable)
		) {
			throw new NeoError(
				"NOT_FOUND",
				"That file did not change in this revision",
			);
		}
		const read = async (entry: TreeEntry | undefined) => {
			if (!entry) return null;
			if (entry.size > STACK_FILES.DIFF_MAX_BYTES) {
				return { bytes: entry.size, text: null, binary: false };
			}
			const data = await repo.readBlob(entry.oid, entry.size);
			if (data.subarray(0, FILES.BINARY_SNIFF_BYTES).includes(0)) {
				return { bytes: entry.size, text: null, binary: true };
			}
			try {
				return {
					bytes: entry.size,
					text: new TextDecoder("utf-8", {
						fatal: true,
						ignoreBOM: true,
					}).decode(data),
					binary: false,
				};
			} catch {
				return { bytes: entry.size, text: null, binary: true };
			}
		};
		const [b, a] = [await read(then), await read(now)];
		const binary = Boolean(b?.binary || a?.binary);
		const side = (s: typeof a) =>
			s === null ? null : { bytes: s.bytes, text: binary ? null : s.text };
		return {
			path: input.path,
			change: !then ? "A" : !now ? "D" : "M",
			binary,
			before: side(b),
			after: side(a),
		};
	}

	/** The paths a restore would change, in full (the callers cut what they show). */
	async #plan(input: RestoreInput & { targetCommit: string }) {
		const repo = this.#repo(input.id, input.dir);
		const tree = await repo.listTree(input.targetCommit);
		const excluded = [
			...new Set([
				...excludedOf(await repo.message(input.targetCommit)),
				...input.currentExclude,
			]),
		];
		const skipped = skipper(excluded);
		const wanted = new Map([...tree].filter(([path]) => !skipped(path)));
		const set = await snapshotSet(input.dir, this.#rules(excluded));
		if (!set.ok) {
			throw new NeoError(
				"INVALID",
				`The files cannot be restored: ${set.reason}`,
			);
		}
		// compared the other way round: what is there now against what was
		const diff = compare(asMap(set.files), wanted);
		return {
			repo,
			wanted,
			excluded,
			current: set.files,
			replace: diff.modified,
			create: diff.deleted,
			delete: diff.added,
		};
	}

	/** The dry run of a restore: what it would replace, create and delete. */
	async restorePlan(input: {
		id: string;
		dir: string;
		rev?: number;
		targetCommit: string | null;
		currentExclude: string[];
	}): Promise<FilesRestorePlan> {
		if (input.targetCommit === null) {
			return {
				versioned: false,
				note: `${NOT_VERSIONED}: ${input.rev === undefined ? "that revision" : `r${input.rev}`} has no file snapshot`,
				replace: [],
				create: [],
				delete: [],
				total: 0,
			};
		}
		const plan = await this.#plan({
			...input,
			rev: input.rev ?? 0,
			targetCommit: input.targetCommit,
		});
		const cut = (list: string[]) => list.slice(0, STACK_FILES.CHANGED_MAX);
		return {
			versioned: true,
			note: null,
			replace: cut(plan.replace),
			create: cut(plan.create),
			delete: cut(plan.delete),
			total: plan.replace.length + plan.create.length + plan.delete.length,
		};
	}

	/**
	 * Makes the files match the target commit within the snapshot set. First nothing in the way is allowed (no link, no
	 * folder where a file belongs); then the files that are there now are committed to `refs/neo/pre-rollback/<time>`; then
	 * files that are not in the target are deleted, and the others are written. `saved` is told that commit before the
	 * first file changes, so that the caller can note what `undo` needs.
	 */
	async restore(
		input: RestoreInput,
		saved?: (commit: string) => void,
	): Promise<{
		restored: number;
		deleted: number;
		preRollback: string | null;
	}> {
		if (input.targetCommit === null) {
			return { restored: 0, deleted: 0, preRollback: null };
		}
		const target = input.targetCommit;
		return this.#serial(input.id, async () => {
			const plan = await this.#plan({ ...input, targetCommit: target });
			const total =
				plan.replace.length + plan.create.length + plan.delete.length;
			if (total === 0) return { restored: 0, deleted: 0, preRollback: null };
			await checkWays(input.dir, plan);
			const ref = `refs/neo/pre-rollback/${this.#o.clock()}`;
			let before: string;
			try {
				await plan.repo.ensure();
				before = await plan.repo.commit(
					plan.current,
					commitMessage(`pre-rollback before r${input.rev}`, plan.excluded),
					ref,
				);
			} catch (error) {
				throw new NeoError(
					"INVALID",
					`The files cannot be restored: the files that are there could not be saved first (${message(error)})`,
				);
			}
			saved?.(before);
			return { ...(await change(input.dir, plan)), preRollback: ref };
		});
	}

	/**
	 * Takes a restore back: what differs between `before` (the files saved ahead of it) and `after` (what it restored) is
	 * as in `before` again. A path that no longer holds what the restore wrote was changed since, and is left as it is.
	 */
	async undo(input: {
		id: string;
		dir: string;
		before: string;
		after: string;
	}): Promise<void> {
		await this.#serial(input.id, async () => {
			const repo = this.#repo(input.id, input.dir);
			const before = await repo.listTree(input.before);
			const after = await repo.listTree(input.after);
			const excluded = excludedOf(await repo.message(input.before));
			const skipped = skipper(excluded);
			const set = await snapshotSet(input.dir, this.#rules(excluded));
			if (!set.ok) {
				throw new NeoError(
					"INVALID",
					`The files cannot be put back: ${set.reason}`,
				);
			}
			const now = asMap(set.files);
			const same = (a?: TreeEntry, b?: TreeEntry) =>
				a?.oid === b?.oid && a?.executable === b?.executable;
			const links = new Set(set.notVersioned);
			const plan = {
				repo,
				wanted: before,
				replace: [] as string[],
				create: [] as string[],
				delete: [] as string[],
			};
			for (const path of new Set([...before.keys(), ...after.keys()])) {
				if (skipped(path) || links.has(path)) continue;
				const [was, wrote, is] = [
					before.get(path),
					after.get(path),
					now.get(path),
				];
				if (same(was, wrote) || !same(is, wrote)) continue;
				if (!was) plan.delete.push(path);
				else (is ? plan.replace : plan.create).push(path);
			}
			await checkWays(input.dir, plan);
			await change(input.dir, plan);
		});
	}

	/**
	 * Drops the refs of revisions that are no longer kept, and pre-rollback refs older than a week, and compacts the
	 * repository when the last time was a day ago. A stack that never had a snapshot has no repository: nothing is done.
	 */
	async prune(input: {
		id: string;
		keepRevs: number[];
		/** Commits that stay whatever their age or their revision (an open rollback note). */
		keep?: string[];
	}): Promise<void> {
		const gitDir = this.#gitDir(input.id);
		const exists = await readFile(join(gitDir, "HEAD")).then(
			() => true,
			() => false,
		);
		if (!exists) return;
		await this.#serial(input.id, async () => {
			const repo = this.#repo(input.id);
			const keep = new Set(input.keepRevs);
			const now = this.#o.clock();
			const drop: string[] = [];
			const held = new Set(input.keep);
			for (const [ref, commit] of await repo.refs("refs/neo/")) {
				if (held.has(commit)) continue;
				const rev = /^refs\/neo\/r(\d+)$/.exec(ref);
				const stamp = /^refs\/neo\/pre-rollback\/(\d+)$/.exec(ref);
				if (rev && !keep.has(Number(rev[1]))) drop.push(ref);
				else if (
					stamp &&
					now - Number(stamp[1]) > STACK_FILES.PRE_ROLLBACK_KEEP_MS
				) {
					drop.push(ref);
				}
			}
			await repo.deleteRefs(drop);
			await this.#collectIfDue(gitDir, repo, now);
		});
	}

	/** `git gc --prune=now`, at most once per `GC_EVERY_MS` for a repository. */
	async #collectIfDue(
		gitDir: string,
		repo: FilesRepo,
		now: number,
	): Promise<void> {
		const stampFile = join(gitDir, "neo-gc-at");
		const last = Number(await readFile(stampFile, "utf8").catch(() => "0"));
		if (now - last < STACK_FILES.GC_EVERY_MS) return;
		await repo.gc();
		await writeFile(stampFile, String(now));
	}

	/**
	 * Deletes refs under `refs/neo/` (a build that retention removed) and collects what nothing holds, like `prune`. A
	 * repository that does not exist is left alone.
	 */
	async dropRefs(input: { id: string; refs: string[] }): Promise<void> {
		const gitDir = this.#gitDir(input.id);
		const exists = await readFile(join(gitDir, "HEAD")).then(
			() => true,
			() => false,
		);
		if (!exists) return;
		await this.#serial(input.id, async () => {
			const repo = this.#repo(input.id);
			await repo.deleteRefs(input.refs);
			await this.#collectIfDue(gitDir, repo, this.#o.clock());
		});
	}

	/**
	 * The snapshots under a ref prefix (`refs/neo/app/`): the ref, its commit and the first line of its message. A repository that
	 * does not exist has none.
	 */
	async list(
		id: string,
		prefix: string,
	): Promise<{ ref: string; commit: string; label: string }[]> {
		const exists = await readFile(join(this.#gitDir(id), "HEAD")).then(
			() => true,
			() => false,
		);
		if (!exists) return [];
		const repo = this.#repo(id);
		const out: { ref: string; commit: string; label: string }[] = [];
		for (const [ref, commit] of await repo.refs(prefix)) {
			const label = (await repo.message(commit)).split("\n")[0] ?? "";
			out.push({ ref, commit, label });
		}
		return out;
	}

	/** Whether the copy `commit` of the stack's files is here (a box that was set up anew has none of the old ones). */
	async has(id: string, commit: string): Promise<boolean> {
		if (!existsSync(this.#gitDir(id))) return false;
		try {
			await this.#repo(id).message(commit);
			return true;
		} catch {
			return false;
		}
	}

	/** The paths that were live data when the commit was made. */
	async excluded(id: string, commit: string): Promise<string[]> {
		return excludedOf(await this.#repo(id).message(commit));
	}
}

/** The change list of a revision: `A`, `M` and `D` by path, at most `CHANGED_MAX` named and the total counted. */
function changes(
	files: Map<string, TreeEntry>,
	before: Map<string, TreeEntry>,
): StackFilesChanged {
	const diff = compare(files, before);
	const all: StackFilesChange[] = [
		...diff.added.map((path) => ({
			path,
			change: "A" as const,
			bytes: files.get(path)?.size ?? 0,
		})),
		...diff.modified.map((path) => ({
			path,
			change: "M" as const,
			bytes: files.get(path)?.size ?? 0,
		})),
		...diff.deleted.map((path) => ({
			path,
			change: "D" as const,
			bytes: before.get(path)?.size ?? 0,
		})),
	].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return {
		entries: all.slice(0, STACK_FILES.CHANGED_MAX),
		total: all.length,
	};
}

type Plan = {
	wanted: Map<string, TreeEntry>;
	replace: string[];
	create: string[];
	delete: string[];
};

/** What a restore never touches: live data, the files other tabs own, and a repository's own folder. */
const skipper = (excluded: string[]) => (path: string) =>
	under(path, excluded) ||
	ALWAYS_EXCLUDE.includes(path) ||
	path.split("/").includes(".git");

/** Deletes and writes what the plan says. */
async function change(
	dir: string,
	plan: Plan & { repo: FilesRepo },
): Promise<{ restored: number; deleted: number }> {
	const root = await openRoot(dir);
	try {
		const deleted = await removeFiles(root, plan);
		const restored = await writeFiles(root, dir, plan);
		return { restored, deleted };
	} finally {
		await root.handle.close().catch(() => {});
	}
}

const inTheWay = (path: string) =>
	new NeoError(
		"INVALID",
		`The files cannot be restored: a link or a different kind of file is in the way of ${path}`,
	);

const segmentsOf = (path: string) =>
	path.split("/").map((part) => Buffer.from(part, "utf8"));

/**
 * Looks at the parents of every path of the plan from the project folder down, without following a link: a link or a file
 * where a folder belongs refuses (unless that file is itself going to be deleted), and so does a folder where a file belongs.
 * Nothing has been changed yet.
 */
async function checkWays(dir: string, plan: Plan): Promise<void> {
	const root = await openRoot(dir);
	const chain = new DirChain(root);
	try {
		const deleting = new Set(plan.delete);
		const kinds = new Map<string, "dir" | "absent">();
		const child = async (parts: Buffer[], name: Buffer) => {
			const ref = await chain.dir(parts);
			return lstat(Buffer.concat([ref.access, Buffer.from("/"), name])).catch(
				(error) => {
					if (code(error) === "ENOENT") return null;
					throw error;
				},
			);
		};
		const folder = async (
			names: string[],
			label: string,
		): Promise<"dir" | "absent"> => {
			if (names.length === 0) return "dir";
			const key = names.join("/");
			const known = kinds.get(key);
			if (known) return known;
			let kind: "dir" | "absent" = "absent";
			if ((await folder(names.slice(0, -1), label)) === "dir") {
				const parts = segmentsOf(key);
				const st = await child(
					parts.slice(0, -1),
					parts[parts.length - 1] as Buffer,
				);
				if (st !== null) {
					if (st.isDirectory()) kind = "dir";
					else if (!(st.isFile() && deleting.has(key))) throw inTheWay(label);
				}
			}
			kinds.set(key, kind);
			return kind;
		};
		for (const path of [...plan.replace, ...plan.create, ...plan.delete]) {
			const names = path.split("/");
			if ((await folder(names.slice(0, -1), path)) !== "dir") continue;
			if (plan.delete.includes(path)) continue;
			const parts = segmentsOf(path);
			const st = await child(
				parts.slice(0, -1),
				parts[parts.length - 1] as Buffer,
			);
			if (st?.isDirectory()) throw inTheWay(path);
		}
	} finally {
		await chain.close();
		await root.handle.close().catch(() => {});
	}
}

/** Unlinks the files that are not in the target (only regular files), then removes the folders they leave empty. */
async function removeFiles(
	root: Awaited<ReturnType<typeof openRoot>>,
	plan: Plan,
): Promise<number> {
	const writer = new TreeWriter(root);
	const needed = new Set<string>();
	for (const path of plan.wanted.keys()) {
		const names = path.split("/").slice(0, -1);
		for (let n = 1; n <= names.length; n++)
			needed.add(names.slice(0, n).join("/"));
	}
	const parents = new Set<string>();
	let deleted = 0;
	try {
		for (const path of plan.delete) {
			const parts = segmentsOf(path);
			let folder: Buffer;
			try {
				folder = await writer.folder(parts);
			} catch (error) {
				if (code(error) === "ENOENT" || code(error) === "ENOTDIR") continue;
				throw error;
			}
			const final = Buffer.concat([
				folder,
				Buffer.from("/"),
				parts[parts.length - 1] as Buffer,
			]);
			const st = await lstat(final).catch(() => null);
			if (!st?.isFile()) continue;
			await unlink(final);
			deleted += 1;
			const names = path.split("/").slice(0, -1);
			for (let n = 1; n <= names.length; n++)
				parents.add(names.slice(0, n).join("/"));
		}
		// deepest first, so a folder that only held folders goes too; never one the target needs
		const emptied = [...parents]
			.filter((p) => !needed.has(p))
			.sort((a, b) => b.split("/").length - a.split("/").length);
		for (const path of emptied) {
			const parts = segmentsOf(path);
			try {
				const folder = await writer.folder(parts);
				await rmdir(
					Buffer.concat([
						folder,
						Buffer.from("/"),
						parts[parts.length - 1] as Buffer,
					]),
				);
			} catch {
				// not empty (something excluded is in it), or already gone
			}
		}
	} finally {
		await writer.close();
	}
	return deleted;
}

/** Writes the files the plan replaces or creates: a new file beside the name, then a rename over it. */
async function writeFiles(
	root: Awaited<ReturnType<typeof openRoot>>,
	dir: string,
	plan: Plan & { repo: FilesRepo },
): Promise<number> {
	const writer = new TreeWriter(root);
	const real = await realpath(dir);
	let written = 0;
	try {
		for (const path of [...plan.replace, ...plan.create].sort()) {
			const entry = plan.wanted.get(path) as TreeEntry;
			const data = await plan.repo.readBlob(entry.oid, entry.size);
			if (data.length !== entry.size) {
				throw new NeoError(
					"INVALID",
					`The files cannot be restored: ${path} could not be read back`,
				);
			}
			const parts = segmentsOf(path);
			await writer.mkdirp(parts.slice(0, -1), 0o775, 0o2775);
			const folder = await writer.folder(parts);
			const tmp = Buffer.concat([
				folder,
				Buffer.from(`/.neo-restore-${randomBytes(6).toString("hex")}`),
			]);
			const final = Buffer.concat([
				folder,
				Buffer.from("/"),
				parts[parts.length - 1] as Buffer,
			]);
			const handle = await open(
				tmp,
				C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW,
				0o664,
			);
			try {
				// the opened file must really be inside the project folder (skipped where there is no /proc)
				const opened = await readlink(`/proc/self/fd/${handle.fd}`).catch(
					() => null,
				);
				if (opened !== null && !opened.startsWith(`${real}/`)) {
					throw new NeoError(
						"INVALID",
						`The files cannot be restored: ${path} leads outside the folder`,
					);
				}
				await handle.writeFile(data);
				await handle.chmod(entry.executable ? 0o775 : 0o664);
				await handle.close();
				await rename(tmp, final);
			} catch (error) {
				await handle.close().catch(() => {});
				await unlink(tmp).catch(() => {});
				throw error;
			}
			written += 1;
		}
	} finally {
		await writer.close();
	}
	return written;
}
