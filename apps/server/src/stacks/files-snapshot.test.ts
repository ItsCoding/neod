import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { STACK_FILES } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { StackFiles } from "./files-snapshot.js";

let base = "";
let state = "";
let project = "";
let now = 1_800_000_000_000;
let files: StackFiles;
const ID = "stack1";
const isRoot = process.getuid?.() === 0;

const put = (path: string, content: string | Buffer = "x", mode?: number) => {
	const full = join(project, path);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content);
	if (mode !== undefined) chmodSync(full, mode);
};
const text = (path: string) => readFileSync(join(project, path), "utf8");
const gone = (path: string) => !existsSync(join(project, path));
const list = (dir = project): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory()
			? [
					`${entry.name}/`,
					...list(join(dir, entry.name)).map((p) => `${entry.name}/${p}`),
				]
			: [entry.name],
	);
const git = (...args: string[]) =>
	execFileSync("git", args, {
		env: {
			PATH: process.env.PATH ?? "",
			GIT_DIR: join(state, ID, "files.git"),
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();

/** Snapshots as revision `rev`, remembering the commit for the next call. */
let last: string | null = null;
async function snap(
	rev: number,
	excludePaths: string[] = [],
	extra: Partial<Parameters<StackFiles["snapshot"]>[0]> = {},
) {
	const result = await files.snapshot({
		id: ID,
		dir: project,
		rev,
		excludePaths,
		previousCommit: last,
		...extra,
	});
	last = result.commit;
	return result;
}

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-files-snapshot-"));
	state = join(base, "state");
	project = join(base, "project");
	mkdirSync(state, { mode: 0o700 });
	mkdirSync(project);
	now = 1_800_000_000_000;
	last = null;
	files = new StackFiles({ stateRoot: state, clock: () => now });
});
afterEach(() => {
	try {
		chmodSync(join(project, "locked"), 0o755);
	} catch {
		// not there
	}
	rmSync(base, { recursive: true, force: true });
});

describe("snapshot", () => {
	test("the first snapshot lists every file as added, with sizes", async () => {
		put("app.txt", "hello");
		put("src/main.c", "int main;");
		put("compose.yaml", "services: {}");
		put(".env", "A=1");
		const result = await snap(1);
		expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
		expect(result.note).toBeNull();
		expect(result.changed).toEqual({
			entries: [
				{ path: "app.txt", change: "A", bytes: 5 },
				{ path: "src/main.c", change: "A", bytes: 9 },
			],
			total: 2,
		});
		expect(git("rev-parse", "refs/neo/r1")).toBe(result.commit);
	});

	test("after edits, additions and deletions the list says M, A and D with sizes", async () => {
		put("keep.txt", "same");
		put("edit.txt", "before");
		put("gone.txt", "doomed!");
		await snap(1);
		put("edit.txt", "after the edit");
		put("new.txt", "fresh");
		rmSync(join(project, "gone.txt"));
		const second = await snap(2);
		expect(second.changed).toEqual({
			entries: [
				{ path: "edit.txt", change: "M", bytes: 14 },
				{ path: "gone.txt", change: "D", bytes: 7 },
				{ path: "new.txt", change: "A", bytes: 5 },
			],
			total: 3,
		});
	});

	test("a change of the execute bit alone is a modification", async () => {
		put("run.sh", "#!/bin/sh\n", 0o644);
		await snap(1);
		chmodSync(join(project, "run.sh"), 0o755);
		expect((await snap(2)).changed?.entries).toEqual([
			{ path: "run.sh", change: "M", bytes: 10 },
		]);
	});

	test("nothing changed is an empty list", async () => {
		put("a.txt");
		await snap(1);
		expect((await snap(2)).changed).toEqual({ entries: [], total: 0 });
	});

	test("600 changed files are cut at 500 and the total says 600", async () => {
		for (let i = 0; i < 600; i++)
			put(`many/f${String(i).padStart(3, "0")}`, "x");
		const result = await snap(1);
		expect(result.changed?.entries).toHaveLength(STACK_FILES.CHANGED_MAX);
		expect(result.changed?.total).toBe(600);
		expect(result.changed?.entries[0]?.path).toBe("many/f000");
	});

	test("bind-mounted paths are not in the commit, and their lines are in its message", async () => {
		put("app.txt");
		put("data/db.bin", "live");
		put("conf/app.conf", "bound");
		const result = await snap(3, ["data", "conf/app.conf"]);
		expect(result.changed?.entries.map((e) => e.path)).toEqual(["app.txt"]);
		expect(git("log", "-1", "--format=%B", "refs/neo/r3")).toBe(
			'r3\n\nx "data"\nx "conf/app.conf"',
		);
		expect(await files.excluded(ID, result.commit as string)).toEqual([
			"data",
			"conf/app.conf",
		]);
	});

	test("symlinks are reported as not versioned and not committed", async () => {
		put("a.txt");
		symlinkSync("a.txt", join(project, "link"));
		const result = await snap(1);
		expect(result.notVersioned).toEqual(["link"]);
		expect(result.changed?.entries.map((e) => e.path)).toEqual(["a.txt"]);
	});

	test("over the cap there is a note and no commit; the deploy goes on", async () => {
		put("big.bin", Buffer.alloc(20));
		const result = await snap(1, [], { rules: { maxBytes: 10 } });
		expect(result).toEqual({
			commit: null,
			changed: null,
			note: "the files are at least 20 bytes (the limit is 10 bytes)",
			notVersioned: [],
		});
		expect(existsSync(join(state, ID, "files.git"))).toBe(false);
	});

	test("a ref name of its own is used for an image project's builds", async () => {
		put("Dockerfile", "FROM debian:13-slim\n");
		const result = await snap(5, [], {
			refName: "refs/neo/b5",
			rules: { alwaysExclude: [] },
		});
		expect(git("rev-parse", "refs/neo/b5")).toBe(result.commit);
		expect(result.changed?.entries.map((e) => e.path)).toEqual(["Dockerfile"]);
	});

	test("a project's own compose.yaml is kept when the rules have no top-level exclusions", async () => {
		put("compose.yaml", "kept");
		const result = await snap(1, [], { rules: { alwaysExclude: [] } });
		expect(result.changed?.entries.map((e) => e.path)).toEqual([
			"compose.yaml",
		]);
	});

	test("a previous commit that is gone counts as no previous commit", async () => {
		put("a.txt");
		const result = await snap(1, [], { previousCommit: "0".repeat(40) });
		expect(result.changed?.entries).toEqual([
			{ path: "a.txt", change: "A", bytes: 1 },
		]);
	});
});

describe("status", () => {
	const status = (deployedCommit: string | null, excludePaths: string[] = []) =>
		files.status({
			id: ID,
			dir: project,
			deployedRev: 1,
			deployedCommit,
			excludePaths,
		});

	test("none without a commit", async () => {
		put("a.txt");
		expect(await status(null)).toEqual({
			state: "none",
			deployedRev: 1,
			changed: 0,
			paths: [],
			note: null,
		});
	});

	test("clean right after a snapshot, changed with the count after edits", async () => {
		put("a.txt", "one");
		put("b.txt", "two");
		put("c.txt", "three");
		const { commit } = await snap(1);
		expect(await status(commit)).toMatchObject({ state: "clean", changed: 0 });
		put("a.txt", "edited");
		rmSync(join(project, "b.txt"));
		put("d.txt", "added");
		expect(await status(commit)).toEqual({
			state: "changed",
			deployedRev: 1,
			changed: 3,
			paths: ["a.txt", "b.txt", "d.txt"],
			note: null,
		});
	});

	test("an edit of a bind-mounted file does not count, nor does compose.yaml or .env", async () => {
		put("a.txt");
		put("data/live.db", "one");
		put("compose.yaml", "one");
		put(".env", "one");
		const { commit } = await snap(1, ["data"]);
		put("data/live.db", "two");
		put("data/more.db", "new");
		put("compose.yaml", "two");
		put(".env", "two");
		expect(await status(commit, ["data"])).toMatchObject({
			state: "clean",
			changed: 0,
		});
	});

	test("lists at most 50 paths and counts all", async () => {
		put("a.txt");
		const { commit } = await snap(1);
		for (let i = 0; i < 80; i++) put(`n/f${String(i).padStart(2, "0")}`, "x");
		const result = await status(commit);
		expect(result.changed).toBe(80);
		expect(result.paths).toHaveLength(50);
	});

	test("unavailable, with the reason, when the folder cannot be compared", async () => {
		put("a.txt", "small");
		const { commit } = await snap(1);
		put("big.bin", Buffer.alloc(STACK_FILES.SNAPSHOT_MAX_BYTES + 1));
		const result = await status(commit);
		expect(result.state).toBe("unavailable");
		expect(result.note).toMatch(
			/^the files are at least .* MB \(the limit is 50 MB\)$/,
		);
	});

	test("unavailable when the commit is not in the repository", async () => {
		put("a.txt");
		await snap(1);
		const result = await status("1".repeat(40));
		expect(result.state).toBe("unavailable");
	});
});

describe("diff", () => {
	test("gives the text of both sides of a changed file", async () => {
		put("a.txt", "line one\n");
		const first = await snap(1);
		put("a.txt", "line one\nline two\n");
		const second = await snap(2);
		const diff = await files.diff({
			id: ID,
			commit: second.commit as string,
			previousCommit: first.commit,
			path: "a.txt",
		});
		expect(diff).toEqual({
			path: "a.txt",
			change: "M",
			binary: false,
			before: { bytes: 9, text: "line one\n" },
			after: { bytes: 18, text: "line one\nline two\n" },
		});
	});

	test("an added file has no before side, a deleted one no after side", async () => {
		put("old.txt", "gone soon");
		const first = await snap(1);
		rmSync(join(project, "old.txt"));
		put("new.txt", "brand new");
		const second = await snap(2);
		const added = await files.diff({
			id: ID,
			commit: second.commit as string,
			previousCommit: first.commit,
			path: "new.txt",
		});
		expect(added).toMatchObject({
			change: "A",
			before: null,
			after: { bytes: 9, text: "brand new" },
		});
		const deleted = await files.diff({
			id: ID,
			commit: second.commit as string,
			previousCommit: first.commit,
			path: "old.txt",
		});
		expect(deleted).toMatchObject({
			change: "D",
			before: { bytes: 9, text: "gone soon" },
			after: null,
		});
	});

	test("a file with a NUL in its first bytes is binary and carries sizes only", async () => {
		put("img.bin", Buffer.from([1, 2, 0, 3]));
		const first = await snap(1);
		put("img.bin", Buffer.from([1, 2, 0, 3, 4, 5]));
		const second = await snap(2);
		expect(
			await files.diff({
				id: ID,
				commit: second.commit as string,
				previousCommit: first.commit,
				path: "img.bin",
			}),
		).toEqual({
			path: "img.bin",
			change: "M",
			binary: true,
			before: { bytes: 4, text: null },
			after: { bytes: 6, text: null },
		});
	});

	test("text that is not UTF-8 is treated as binary", async () => {
		put("latin.txt", Buffer.from([0x63, 0xe9]));
		const first = await snap(1);
		expect(
			(
				await files.diff({
					id: ID,
					commit: first.commit as string,
					previousCommit: null,
					path: "latin.txt",
				})
			).binary,
		).toBe(true);
	});

	test("a file over the diff limit has sizes and no text", async () => {
		put("big.txt", "a".repeat(STACK_FILES.DIFF_MAX_BYTES + 1));
		const first = await snap(1);
		const diff = await files.diff({
			id: ID,
			commit: first.commit as string,
			previousCommit: null,
			path: "big.txt",
		});
		expect(diff.after).toEqual({
			bytes: STACK_FILES.DIFF_MAX_BYTES + 1,
			text: null,
		});
	});

	test("a path that did not change in that revision is not found", async () => {
		put("same.txt", "same");
		put("other.txt", "one");
		const first = await snap(1);
		put("other.txt", "two");
		const second = await snap(2);
		for (const path of ["same.txt", "nowhere.txt"]) {
			await expect(
				files.diff({
					id: ID,
					commit: second.commit as string,
					previousCommit: first.commit,
					path,
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		}
	});
});

describe("restore", () => {
	const input = (target: string | null, currentExclude: string[] = []) => ({
		id: ID,
		dir: project,
		rev: 1,
		targetCommit: target,
		currentExclude,
	});

	test("rewrites changed files, recreates deleted ones and deletes the ones added since", async () => {
		put("edit.txt", "original");
		put("gone.txt", "bring me back");
		put("sub/deep/keep.txt", "unchanged");
		const first = await snap(1);
		put("edit.txt", "edited later");
		rmSync(join(project, "gone.txt"));
		put("added.txt", "added later");
		put("sub/added/more.txt", "added later too");
		const plan = await files.restorePlan(input(first.commit));
		expect(plan).toEqual({
			versioned: true,
			note: null,
			replace: ["edit.txt"],
			create: ["gone.txt"],
			delete: ["added.txt", "sub/added/more.txt"],
			total: 4,
		});
		now += 1000;
		const done = await files.restore(input(first.commit));
		expect(done).toMatchObject({ restored: 2, deleted: 2 });
		expect(text("edit.txt")).toBe("original");
		expect(text("gone.txt")).toBe("bring me back");
		expect(text("sub/deep/keep.txt")).toBe("unchanged");
		expect(gone("added.txt")).toBe(true);
		// the folder only the deleted file was in is removed, the others stay
		expect(gone("sub/added")).toBe(true);
		expect(existsSync(join(project, "sub/deep"))).toBe(true);
	});

	test("first commits what is there to refs/neo/pre-rollback/<clock>", async () => {
		put("a.txt", "v1");
		const first = await snap(1);
		put("a.txt", "v2 with more");
		put("b.txt", "only in v2");
		now = 1_800_000_123_456;
		const done = await files.restore(input(first.commit));
		expect(done.preRollback).toBe("refs/neo/pre-rollback/1800000123456");
		const commit = git("rev-parse", done.preRollback as string);
		const tree = git("ls-tree", "-r", "--name-only", commit).split("\n");
		expect(tree).toEqual(["a.txt", "b.txt"]);
		const blob = git("ls-tree", commit, "a.txt").split(/\s+/)[2] as string;
		expect(git("cat-file", "blob", blob)).toBe("v2 with more");
		expect(text("a.txt")).toBe("v1");
	});

	test("leaves compose.yaml, .env, .git and bind-mounted paths alone, those of the target and those of now", async () => {
		put("a.txt", "v1");
		put("data/live.db", "live at r1");
		put("scratch/s.txt", "versioned at r1");
		put("compose.yaml", "compose r1");
		put(".env", "A=1");
		put(".git/HEAD", "ref: x");
		const first = await snap(1, ["data"]);
		put("a.txt", "v2");
		put("data/live.db", "live later");
		put("data/new.db", "newer");
		put("scratch/s.txt", "live now");
		put("scratch/t.txt", "live too");
		put("compose.yaml", "compose r2");
		put(".env", "A=2");
		put(".git/HEAD", "ref: y");
		const done = await files.restore(input(first.commit, ["scratch"]));
		expect(done).toMatchObject({ restored: 1, deleted: 0 });
		expect(text("a.txt")).toBe("v1");
		expect(text("data/live.db")).toBe("live later");
		expect(text("data/new.db")).toBe("newer");
		expect(text("scratch/s.txt")).toBe("live now");
		expect(text("scratch/t.txt")).toBe("live too");
		expect(text("compose.yaml")).toBe("compose r2");
		expect(text(".env")).toBe("A=2");
		expect(text(".git/HEAD")).toBe("ref: y");
	});

	test("keeps the execute bit and gives files 0664 and 0775", async () => {
		put("run.sh", "#!/bin/sh\n", 0o755);
		put("plain.txt", "p", 0o600);
		put("sub/in.txt", "i");
		const first = await snap(1);
		rmSync(join(project, "run.sh"));
		rmSync(join(project, "plain.txt"));
		rmSync(join(project, "sub"), { recursive: true });
		await files.restore(input(first.commit));
		expect(statSync(join(project, "run.sh")).mode & 0o7777).toBe(0o775);
		expect(statSync(join(project, "plain.txt")).mode & 0o7777).toBe(0o664);
		expect(statSync(join(project, "sub")).mode & 0o7777).toBe(0o2775);
		expect(list().sort()).toEqual([
			"plain.txt",
			"run.sh",
			"sub/",
			"sub/in.txt",
		]);
	});

	test("replaces a link where a file belongs by the file, without following the link", async () => {
		put("a.txt", "from the snapshot");
		const first = await snap(1);
		rmSync(join(project, "a.txt"));
		writeFileSync(join(base, "outside.txt"), "outside");
		symlinkSync(join(base, "outside.txt"), join(project, "a.txt"));
		await files.restore(input(first.commit));
		expect(lstatSync(join(project, "a.txt")).isSymbolicLink()).toBe(false);
		expect(text("a.txt")).toBe("from the snapshot");
		expect(readFileSync(join(base, "outside.txt"), "utf8")).toBe("outside");
	});

	test("refuses, changing nothing, when a parent folder became a link to a folder outside", async () => {
		put("d/a.txt", "original");
		put("other.txt", "original");
		const first = await snap(1);
		put("other.txt", "edited");
		mkdirSync(join(base, "outside"));
		writeFileSync(join(base, "outside", "a.txt"), "outside content");
		rmSync(join(project, "d"), { recursive: true });
		symlinkSync(join(base, "outside"), join(project, "d"));
		await expect(files.restore(input(first.commit))).rejects.toThrow(
			/in the way/,
		);
		expect(readFileSync(join(base, "outside", "a.txt"), "utf8")).toBe(
			"outside content",
		);
		expect(readdirSync(join(base, "outside"))).toEqual(["a.txt"]);
		// nothing was done before the refusal
		expect(text("other.txt")).toBe("edited");
		expect(lstatSync(join(project, "d")).isSymbolicLink()).toBe(true);
	});

	test("refuses when a folder is where a file belongs", async () => {
		put("a.txt", "original");
		const first = await snap(1);
		rmSync(join(project, "a.txt"));
		put("a.txt/inside", "folder content");
		await expect(files.restore(input(first.commit))).rejects.toThrow(
			/in the way/,
		);
		expect(text("a.txt/inside")).toBe("folder content");
	});

	test("a folder that was replaced by a file is brought back and the file goes", async () => {
		put("thing/inner.txt", "I was in a folder");
		const first = await snap(1);
		rmSync(join(project, "thing"), { recursive: true });
		put("thing", "now a file");
		await files.restore(input(first.commit));
		expect(text("thing/inner.txt")).toBe("I was in a folder");
		expect(list()).toEqual(["thing/", "thing/inner.txt"]);
	});

	test("refuses when the folder is over the cap, with the reason", async () => {
		put("a.txt");
		const first = await snap(1);
		put("big.bin", Buffer.alloc(STACK_FILES.SNAPSHOT_MAX_BYTES + 1));
		await expect(files.restore(input(first.commit))).rejects.toThrow(
			/^The files cannot be restored: the files are .* MB/,
		);
		expect(existsSync(join(project, "big.bin"))).toBe(true);
	});

	test.skipIf(isRoot)(
		"refuses, changing nothing, when a folder cannot be read",
		async () => {
			put("a.txt", "v1");
			const first = await snap(1);
			put("a.txt", "v2");
			put("locked/x.txt", "x");
			chmodSync(join(project, "locked"), 0o000);
			await expect(files.restore(input(first.commit))).rejects.toThrow(
				"The files cannot be restored: locked cannot be read (EACCES)",
			);
			expect(text("a.txt")).toBe("v2");
		},
	);

	test("without a target commit the plan says the files are left as they are and nothing is touched", async () => {
		put("a.txt", "keep");
		const plan = await files.restorePlan({ ...input(null), rev: 4 });
		expect(plan).toEqual({
			versioned: false,
			note: "Files are left as they are: r4 has no file snapshot",
			replace: [],
			create: [],
			delete: [],
			total: 0,
		});
		expect(await files.restore({ ...input(null), rev: 4 })).toEqual({
			restored: 0,
			deleted: 0,
			preRollback: null,
		});
		expect(text("a.txt")).toBe("keep");
		expect(existsSync(join(state, ID, "files.git"))).toBe(false);
	});

	test("the plan lists at most 500 paths per kind and counts all", async () => {
		put("a.txt");
		const first = await snap(1);
		for (let i = 0; i < 600; i++) put(`n/f${i}`, "x");
		const plan = await files.restorePlan(input(first.commit));
		expect(plan.delete).toHaveLength(500);
		expect(plan.total).toBe(600);
	});
});

describe("prune", () => {
	const refs = () =>
		git("for-each-ref", "--format=%(refname)").split("\n").sort();

	test("deletes the refs of pruned revisions and the old pre-rollback refs", async () => {
		put("a.txt", "one");
		await snap(1);
		put("a.txt", "two");
		await snap(2);
		put("a.txt", "three");
		await snap(3);
		const first = git("rev-parse", "refs/neo/r1");
		const old = `refs/neo/pre-rollback/${now - STACK_FILES.PRE_ROLLBACK_KEEP_MS - 1}`;
		const fresh = `refs/neo/pre-rollback/${now - 1000}`;
		git("update-ref", old, first);
		git("update-ref", fresh, first);
		await files.prune({ id: ID, keepRevs: [2, 3] });
		expect(refs()).toEqual([
			`refs/neo/pre-rollback/${now - 1000}`,
			"refs/neo/r2",
			"refs/neo/r3",
		]);
	});

	test("runs gc at most once per GC_EVERY_MS", async () => {
		put("a.txt", "unique blob one");
		await snap(1);
		put("a.txt", "unique blob two");
		await snap(2);
		put("a.txt", "unique blob three");
		await snap(3);
		const blobOf = (rev: number) =>
			git("ls-tree", `refs/neo/r${rev}`, "a.txt").split(/\s+/)[2] as string;
		const [one, two] = [blobOf(1), blobOf(2)];
		// the first prune finds no stamp: it collects
		await files.prune({ id: ID, keepRevs: [2, 3] });
		expect(() => git("cat-file", "-e", one)).toThrow();
		expect(git("cat-file", "-e", two)).toBe("");
		// an hour later another revision is pruned: no collection yet
		now += 3_600_000;
		await files.prune({ id: ID, keepRevs: [3] });
		expect(() =>
			git("rev-parse", "--verify", "--quiet", "refs/neo/r2"),
		).toThrow();
		expect(git("cat-file", "-e", two)).toBe("");
		// a day after the first run it collects
		now += STACK_FILES.GC_EVERY_MS;
		await files.prune({ id: ID, keepRevs: [3] });
		expect(() => git("cat-file", "-e", two)).toThrow();
	});

	test("does nothing for a stack that has no repository", async () => {
		await files.prune({ id: "never-snapshotted", keepRevs: [1] });
		expect(existsSync(join(state, "never-snapshotted"))).toBe(false);
	});
});

describe("dropRefs", () => {
	test("deletes the named refs under refs/neo/ and nothing else", async () => {
		put("a.txt", "one");
		await snap(1);
		put("a.txt", "two");
		await snap(2);
		await files.dropRefs({ id: ID, refs: ["refs/neo/r1", "refs/neo/missing"] });
		expect(
			git("for-each-ref", "--format=%(refname)").split("\n").sort(),
		).toEqual(["refs/neo/r2"]);
	});

	test("refuses a name outside refs/neo/ before git runs", async () => {
		put("a.txt", "one");
		await snap(1);
		await expect(
			files.dropRefs({ id: ID, refs: ["refs/heads/main"] }),
		).rejects.toThrow(/snapshot ref/);
		await expect(
			files.dropRefs({ id: ID, refs: ["refs/neo/../../x"] }),
		).rejects.toThrow(/snapshot ref/);
		expect(git("for-each-ref", "--format=%(refname)")).toBe("refs/neo/r1");
	});

	test("does nothing for a repository that is not there", async () => {
		await files.dropRefs({ id: "never-snapshotted", refs: ["refs/neo/b1"] });
		expect(existsSync(join(state, "never-snapshotted"))).toBe(false);
	});

	test("collects the blobs of the dropped refs", async () => {
		put("a.txt", "unique blob one");
		await snap(1);
		put("a.txt", "unique blob two");
		await snap(2);
		const one = git("ls-tree", "refs/neo/r1", "a.txt").split(
			/\s+/,
		)[2] as string;
		await files.dropRefs({ id: ID, refs: ["refs/neo/r1"] });
		expect(() => git("cat-file", "-e", one)).toThrow();
	});
});

describe("repoDir", () => {
	test("a second layout (image projects) puts the repository elsewhere", async () => {
		const images = new StackFiles({
			stateRoot: state,
			clock: () => now,
			repoDir: (id) => join(state, ".images", id, "files.git"),
		});
		put("Dockerfile", "FROM debian:13-slim\n");
		const result = await images.snapshot({
			id: "img1",
			dir: project,
			rev: 1,
			excludePaths: [],
			previousCommit: null,
			rules: { alwaysExclude: [] },
		});
		expect(result.commit).not.toBeNull();
		expect(
			existsSync(join(state, ".images", "img1", "files.git", "HEAD")),
		).toBe(true);
		expect(existsSync(join(state, "img1"))).toBe(false);
	});
});
