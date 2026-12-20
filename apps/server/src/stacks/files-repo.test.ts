import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FilesRepo, spawnFilesGit } from "./files-repo.js";
import { type SnapshotFile, snapshotSet } from "./files-set.js";

let base = "";
let state = "";
let project = "";
let repo: FilesRepo;
const NOW = 1_800_000_000_000;

const put = (path: string, content: string | Buffer = "x", mode?: number) => {
	const full = join(project, path);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content);
	if (mode !== undefined) chmodSync(full, mode);
};
/** Runs the real git against the internal repository, for the checks. */
const git = (...args: string[]) =>
	execFileSync("git", args, {
		env: {
			PATH: process.env.PATH ?? "",
			GIT_DIR: join(state, "files.git"),
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
const setOf = async (): Promise<SnapshotFile[]> => {
	const set = await snapshotSet(project, {
		alwaysExclude: ["compose.yaml", ".env"],
		excludePaths: [],
		maxBytes: 10 * 1024 * 1024,
	});
	if (!set.ok) throw new Error(set.reason);
	return set.files;
};

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-files-repo-"));
	state = join(base, "state");
	project = join(base, "project");
	mkdirSync(state, { mode: 0o700 });
	mkdirSync(project);
	repo = new FilesRepo({
		gitDir: join(state, "files.git"),
		workTree: project,
		home: state,
		indexFile: join(state, "files.index"),
		clock: () => NOW,
	});
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

describe("FilesRepo", () => {
	test("ensure makes a bare sha1 repository that only its owner can enter, and does it once", async () => {
		await repo.ensure();
		expect(statSync(join(state, "files.git")).mode & 0o777).toBe(0o700);
		expect(git("rev-parse", "--is-bare-repository")).toBe("true");
		expect(git("rev-parse", "--show-object-format")).toBe("sha1");
		writeFileSync(join(state, "files.git", "marker"), "kept");
		await repo.ensure();
		expect(existsSync(join(state, "files.git", "marker"))).toBe(true);
	});

	test("commit then listTree returns the set with sizes and execute bits, readBlob the bytes", async () => {
		put("a.txt", "alpha\n");
		put("sub/run.sh", "#!/bin/sh\n", 0o755);
		put("bin.dat", Buffer.from([0, 1, 2, 3, 0xff]));
		const set = await setOf();
		await repo.ensure();
		const commit = await repo.commit(set, "r1", "refs/neo/r1");
		expect(commit).toMatch(/^[0-9a-f]{40}$/);
		expect(git("rev-parse", "refs/neo/r1")).toBe(commit);
		const tree = await repo.listTree(commit);
		expect([...tree.keys()]).toEqual(["a.txt", "bin.dat", "sub/run.sh"]);
		expect(tree.get("a.txt")).toMatchObject({ size: 6, executable: false });
		expect(tree.get("sub/run.sh")).toMatchObject({
			size: 10,
			executable: true,
		});
		expect(tree.get("bin.dat")?.size).toBe(5);
		const oid = tree.get("a.txt")?.oid as string;
		expect(oid).toBe(set.find((f) => f.path === "a.txt")?.oid);
		expect(await repo.readBlob(oid, 1024)).toEqual(Buffer.from("alpha\n"));
		expect(
			await repo.readBlob(tree.get("bin.dat")?.oid as string, 1024),
		).toEqual(Buffer.from([0, 1, 2, 3, 0xff]));
	});

	test("a commit has no parent, the author neo and the clock's date; its message comes back", async () => {
		put("a.txt");
		await repo.ensure();
		const message = 'r4\n\nx "data"\nx "a b"';
		const commit = await repo.commit(await setOf(), message, "refs/neo/r4");
		expect(await repo.message(commit)).toBe(message);
		const raw = git("cat-file", "commit", commit);
		expect(raw).not.toContain("\nparent ");
		expect(raw).toContain(`author neo <neo@localhost> ${NOW / 1000} +0000`);
		expect(raw).toContain(`committer neo <neo@localhost> ${NOW / 1000} +0000`);
	});

	test("an empty set is a commit of the empty tree", async () => {
		await repo.ensure();
		const commit = await repo.commit([], "r1", "refs/neo/r1");
		expect((await repo.listTree(commit)).size).toBe(0);
	});

	test("refs lists a prefix, deleteRefs removes them, and gc drops what no ref holds", async () => {
		put("a.txt", "unique content one");
		await repo.ensure();
		const first = await repo.commit(await setOf(), "r1", "refs/neo/r1");
		put("a.txt", "unique content two");
		await repo.commit(await setOf(), "r2", "refs/neo/r2");
		await repo.commit(await setOf(), "p", "refs/neo/pre-rollback/1700");
		const refs = await repo.refs("refs/neo/");
		expect([...refs.keys()].sort()).toEqual([
			"refs/neo/pre-rollback/1700",
			"refs/neo/r1",
			"refs/neo/r2",
		]);
		expect(refs.get("refs/neo/r1")).toBe(first);
		const oldBlob = (await repo.listTree(first)).get("a.txt")?.oid as string;
		expect(git("cat-file", "-e", oldBlob)).toBe("");
		await repo.deleteRefs(["refs/neo/r1"]);
		expect([...(await repo.refs("refs/neo/")).keys()].sort()).toEqual([
			"refs/neo/pre-rollback/1700",
			"refs/neo/r2",
		]);
		await repo.gc();
		expect(() => git("cat-file", "-e", oldBlob)).toThrow();
		// what a ref still holds stays
		const kept = (await repo.listTree(refs.get("refs/neo/r2") as string)).get(
			"a.txt",
		)?.oid as string;
		expect(git("cat-file", "-e", kept)).toBe("");
	});

	test("a hook in the repository, or a hooksPath in the work tree's own .git, never runs", async () => {
		await repo.ensure();
		const marker = join(base, "hook-ran");
		const hook = `#!/bin/sh\necho ran >> ${marker}\n`;
		for (const name of ["reference-transaction", "pre-commit", "post-commit"]) {
			mkdirSync(join(state, "files.git", "hooks"), { recursive: true });
			writeFileSync(join(state, "files.git", "hooks", name), hook, {
				mode: 0o755,
			});
		}
		// the project is itself a git work tree whose own configuration points at hooks and a program
		execFileSync("git", ["init", "-q", project]);
		const hooks = join(project, "evil-hooks");
		mkdirSync(hooks);
		for (const name of ["reference-transaction", "pre-commit", "post-commit"]) {
			writeFileSync(join(hooks, name), hook, { mode: 0o755 });
		}
		writeFileSync(
			join(project, ".git", "config"),
			`[core]\n\thooksPath = ${hooks}\n\tfsmonitor = ${join(base, "fsmonitor")}\n`,
			{ flag: "a" },
		);
		writeFileSync(
			join(base, "fsmonitor"),
			`#!/bin/sh\necho fsmonitor >> ${marker}\n`,
			{ mode: 0o755 },
		);
		put("a.txt");
		await repo.commit(await setOf(), "r1", "refs/neo/r1");
		await repo.listTree(await repo.commit(await setOf(), "r2", "refs/neo/r2"));
		await repo.gc();
		expect(existsSync(marker)).toBe(false);
	});

	// M-2: no command here reads a work tree, so none is named: a later change that reads one (add, status, filters) would
	// otherwise read the untrusted folder without anyone deciding so
	test("no git call is given the project folder as a work tree", async () => {
		const seen: Record<string, string>[] = [];
		const watched = new FilesRepo({
			gitDir: join(state, "files.git"),
			workTree: project,
			home: state,
			indexFile: join(state, "files.index"),
			clock: () => NOW,
			exec: async (argv, opts) => {
				seen.push(opts.env);
				return spawnFilesGit(argv, opts);
			},
		});
		put("a.txt");
		await watched.ensure();
		const commit = await watched.commit(await setOf(), "r1", "refs/neo/r1");
		await watched.listTree(commit);
		await watched.refs("refs/neo/");
		await watched.gc();
		expect(seen.length).toBeGreaterThan(5);
		for (const env of seen) {
			expect(Object.keys(env)).not.toContain("GIT_WORK_TREE");
			expect(JSON.stringify(env)).not.toContain(project);
		}
	});

	test("the work tree's own .git is left exactly as it was", async () => {
		execFileSync("git", ["init", "-q", project]);
		put("a.txt", "tracked by the project's own git");
		execFileSync("git", ["-C", project, "add", "a.txt"]);
		const own = (name: string) => readFileSync(join(project, ".git", name));
		const before = {
			head: own("HEAD"),
			index: own("index"),
			config: own("config"),
		};
		await repo.ensure();
		await repo.commit(await setOf(), "r1", "refs/neo/r1");
		expect(own("HEAD")).toEqual(before.head);
		expect(own("index")).toEqual(before.index);
		expect(own("config")).toEqual(before.config);
		expect(existsSync(join(project, ".git", "refs", "neo"))).toBe(false);
	});

	test("a file that changed after the set was taken is refused, not saved under the old id", async () => {
		put("a.txt", "before");
		const set = await setOf();
		put("a.txt", "after!");
		await repo.ensure();
		await expect(repo.commit(set, "r1", "refs/neo/r1")).rejects.toThrow(
			/a\.txt changed/,
		);
		expect((await repo.refs("refs/neo/")).size).toBe(0);
	});

	test("a path that became a link after the set was taken is not followed", async () => {
		put("d/a.txt", "inside");
		const set = await setOf();
		writeFileSync(join(base, "secret.txt"), "inside");
		rmSync(join(project, "d"), { recursive: true });
		symlinkSync(base, join(project, "d"));
		await repo.ensure();
		await expect(repo.commit(set, "r1", "refs/neo/r1")).rejects.toThrow();
		expect((await repo.refs("refs/neo/")).size).toBe(0);
	});

	test("arguments that could be options or odd ref names are refused before git runs", async () => {
		await repo.ensure();
		await expect(repo.readBlob("--help", 10)).rejects.toThrow();
		await expect(repo.listTree("-r")).rejects.toThrow();
		await expect(repo.commit([], "m", "../x")).rejects.toThrow();
		await expect(repo.commit([], "m", "refs/heads/main")).rejects.toThrow();
		await expect(repo.deleteRefs(["refs/neo/../../x"])).rejects.toThrow();
		await expect(repo.message("zz")).rejects.toThrow();
	});

	test("a blob over the limit is refused", async () => {
		put("a.txt", "0123456789");
		await repo.ensure();
		const commit = await repo.commit(await setOf(), "r1", "refs/neo/r1");
		const oid = (await repo.listTree(commit)).get("a.txt")?.oid as string;
		await expect(repo.readBlob(oid, 5)).rejects.toThrow(/too large/);
	});

	test("the index file is not left behind", async () => {
		put("a.txt");
		await repo.ensure();
		await repo.commit(await setOf(), "r1", "refs/neo/r1");
		expect(existsSync(join(state, "files.index"))).toBe(false);
	});
});
