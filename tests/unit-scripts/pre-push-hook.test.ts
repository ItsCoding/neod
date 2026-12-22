import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const hook = join(root, "scripts/hooks/pre-push");
const installer = join(root, "scripts/install-hooks.sh");
const ZERO = "0".repeat(40);

let work: string;
let repo: string;

const env = () => ({
	PATH: process.env.PATH ?? "",
	HOME: work,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
});

function git(args: string[], cwd = repo) {
	const r = spawnSync("git", args, { cwd, encoding: "utf8", env: env() });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}

function commit(files: Record<string, string>, message = "c") {
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(join(repo, name, ".."), { recursive: true });
		writeFileSync(join(repo, name), text);
	}
	git(["add", "-A"]);
	git(["commit", "-q", "-m", message]);
	return git(["rev-parse", "HEAD"]);
}

/** Runs the hook the way git does: remote name and URL as arguments, one line per ref on stdin. */
function push(local: string, remote = ZERO, remoteName = "origin", cwd = repo) {
	const r = spawnSync("sh", [hook, remoteName, "/nowhere"], {
		cwd,
		encoding: "utf8",
		env: env(),
		input: `refs/heads/main ${local} refs/heads/main ${remote}\n`,
		timeout: 30_000,
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

const patterns = (...lines: string[]) =>
	writeFileSync(
		join(repo, "publish/personal-patterns.local.txt"),
		`${lines.join("\n")}\n`,
	);

beforeEach(() => {
	work = realpathSync(mkdtempSync(join(tmpdir(), "neo-pre-push-")));
	repo = join(work, "repo");
	mkdirSync(join(repo, "publish"), { recursive: true });
	git(["init", "-q", "-b", "main"], repo);
	// As in the real repository: the personal files are git-ignored, so they are never part of a commit.
	writeFileSync(join(repo, ".gitignore"), "publish/*.local.txt\n");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("scripts/hooks/pre-push", () => {
	it("warns and allows the push when the patterns file is missing", () => {
		const sha = commit({ "a.txt": "my-login-name\n" });
		const r = push(sha);
		expect(r.status).toBe(0);
		expect(r.err).toContain("personal-patterns.local.txt is missing");
	});

	it("warns and allows the push when the file holds no pattern", () => {
		patterns("# only a comment", "");
		const sha = commit({ "a.txt": "my-login-name\n" });
		const r = push(sha);
		expect(r.status).toBe(0);
		expect(r.err).toContain("holds no usable pattern");
	});

	it("allows a push without a match", () => {
		patterns("\\bmy-login-name\\b");
		const sha = commit({ "a.txt": "nothing personal here\n" });
		const r = push(sha);
		expect(r).toMatchObject({ status: 0, err: "" });
	});

	it("refuses a match in an added line and prints the file, not the text", () => {
		patterns("\\bmy-login-name\\b");
		commit({ "ok.txt": "fine\n" });
		const sha = commit({ "docs/notes.md": "owner is My-Login-Name today\n" });
		const r = push(sha);
		expect(r.status).toBe(1);
		expect(r.err).toContain("docs/notes.md");
		expect(r.err).not.toContain("ok.txt");
		expect(r.err.toLowerCase()).not.toContain("my-login-name");
		expect(r.out.toLowerCase()).not.toContain("my-login-name");
	});

	it("refuses a match in a file name", () => {
		patterns("example-private-host");
		const sha = commit({ "docs/example-private-host.txt": "clean\n" });
		const r = push(sha);
		expect(r.status).toBe(1);
		expect(r.err).toContain("docs/example-private-host.txt");
	});

	it("matches a line that is not a valid expression literally", () => {
		patterns("secret(thing");
		const clean = commit({ "a.txt": "secret thing\n" });
		expect(push(clean).status).toBe(0);
		const sha = commit({ "b.txt": "x secret(thing y\n" });
		const r = push(sha);
		expect(r.status).toBe(1);
		expect(r.err).toContain("b.txt");
	});

	it("only looks at the new commits of an existing branch", () => {
		patterns("my-login-name");
		const old = commit({ "old.txt": "my-login-name\n" });
		const sha = commit({ "new.txt": "clean\n" });
		expect(push(sha, old).status).toBe(0);
		expect(push(sha).status).toBe(1);
	});

	it("catches a value that a later commit of the same push removed again", () => {
		patterns("my-login-name");
		const base = commit({ "a.txt": "clean\n" });
		commit({ "a.txt": "my-login-name\n" });
		const sha = commit({ "a.txt": "clean again\n" });
		const r = push(sha, base);
		expect(r.status).toBe(1);
		expect(r.err).toContain("a.txt");
	});

	it("does not look at lines a commit removes", () => {
		patterns("my-login-name");
		const old = commit({ "a.txt": "my-login-name\n" });
		const sha = commit({ "a.txt": "clean\n" });
		expect(push(sha, old).status).toBe(0);
	});

	it("ignores a deletion", () => {
		patterns("my-login-name");
		commit({ "a.txt": "my-login-name\n" });
		const r = spawnSync("sh", [hook, "origin", "/nowhere"], {
			cwd: repo,
			encoding: "utf8",
			env: env(),
			input: `(delete) ${ZERO} refs/heads/gone ${"1".repeat(40)}\n`,
		});
		expect(r.status).toBe(0);
	});

	it("warns, by line number only, about a pattern that uses \\d or (?...)", () => {
		patterns("# a comment", "port-[0-9]+", "host-\\d+", "(?:abc)xyz");
		const sha = commit({ "a.txt": "nothing personal here\n" });
		const r = push(sha);
		expect(r.status).toBe(0);
		expect(r.err).toContain("line 3 of publish/personal-patterns.local.txt");
		expect(r.err).toContain("line 4 of publish/personal-patterns.local.txt");
		expect(r.err).not.toContain("line 2 ");
		expect(r.err).not.toContain("host-");
		expect(r.err).not.toContain("abc");
	});

	it("refuses when the new commits cannot be listed", () => {
		patterns("my-login-name");
		commit({ "a.txt": "clean\n" });
		const r = push("1".repeat(40));
		expect(r.status).toBe(1);
		expect(r.err).toContain("could not list the new commits");
	});

	it("refuses when no temporary folder can be made", () => {
		patterns("my-login-name");
		const sha = commit({ "a.txt": "clean\n" });
		const r = spawnSync("sh", [hook, "origin", "/nowhere"], {
			cwd: repo,
			encoding: "utf8",
			env: { ...env(), TMPDIR: join(work, "no-such-folder") },
			input: `refs/heads/main ${sha} refs/heads/main ${ZERO}\n`,
		});
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("no temporary folder");
	});

	it("does not count commits that the remote already has when the branch is new", () => {
		patterns("my-login-name");
		const remote = join(work, "remote.git");
		git(["init", "-q", "--bare", remote], work);
		const old = commit({ "old.txt": "my-login-name\n" });
		git(["remote", "add", "origin", remote]);
		git(["push", "-q", "origin", "main"]);
		git(["fetch", "-q", "origin"]);
		const sha = commit({ "new.txt": "clean\n" });
		expect(push(sha, ZERO, "origin").status).toBe(0);
		// A remote that is only named by its URL has no tracking refs to subtract: everything is checked.
		expect(push(sha, ZERO, "https://example.com/x.git").status).toBe(1);
		expect(old).not.toBe(sha);
	});

	describe("in a linked worktree (the git-ignored files exist only in the main checkout)", () => {
		let wt: string;
		beforeEach(() => {
			commit({ "base.txt": "base\n" });
			wt = join(work, "wt");
			git(["worktree", "add", "-q", "-b", "feature", wt]);
		});

		/** Commits in the worktree (its own HEAD), as an agent does. */
		const commitInWt = (files: Record<string, string>) => {
			for (const [name, text] of Object.entries(files)) {
				mkdirSync(join(wt, name, ".."), { recursive: true });
				writeFileSync(join(wt, name), text);
			}
			git(["add", "-A"], wt);
			git(["commit", "-q", "-m", "c"], wt);
			return git(["rev-parse", "HEAD"], wt);
		};

		it("starts without a copy of the patterns file", () => {
			patterns("my-login-name");
			expect(existsSync(join(wt, "publish/personal-patterns.local.txt"))).toBe(
				false,
			);
		});

		it("refuses a match, found through the patterns file of the main checkout", () => {
			patterns("my-login-name");
			const sha = commitInWt({ "docs/notes.md": "owner is my-login-name\n" });
			const r = push(sha, ZERO, "origin", wt);
			expect(r.status).toBe(1);
			expect(r.err).toContain("docs/notes.md");
			expect(r.err.toLowerCase()).not.toContain("my-login-name");
			expect(r.out.toLowerCase()).not.toContain("my-login-name");
		});

		it("allows a clean push without a warning", () => {
			patterns("my-login-name");
			const sha = commitInWt({ "a.txt": "clean\n" });
			expect(push(sha, ZERO, "origin", wt)).toMatchObject({
				status: 0,
				err: "",
			});
		});

		it("uses the allow-list of the main checkout too", () => {
			patterns("ugreen");
			writeFileSync(
				join(repo, "publish/personal-patterns.allow.local.txt"),
				"ugreen\n",
			);
			const sha = commitInWt({ "nas.ts": 'const kind = "ugreen";\n' });
			expect(push(sha, ZERO, "origin", wt).status).toBe(0);
		});

		it("prefers a file of the worktree itself", () => {
			patterns("my-login-name");
			mkdirSync(join(wt, "publish"), { recursive: true });
			writeFileSync(
				join(wt, "publish/personal-patterns.local.txt"),
				"other-value\n",
			);
			const sha = commitInWt({ "a.txt": "my-login-name\n" });
			expect(push(sha, ZERO, "origin", wt).status).toBe(0);
		});

		it("without a patterns file anywhere it warns and allows the push", () => {
			const sha = commitInWt({ "a.txt": "my-login-name\n" });
			const r = push(sha, ZERO, "origin", wt);
			expect(r.status).toBe(0);
			expect(r.err).toContain("is missing");
			expect(r.err).toContain("main checkout");
		});
	});

	describe("allow-list", () => {
		const allow = (...lines: string[]) =>
			writeFileSync(
				join(repo, "publish/personal-patterns.allow.local.txt"),
				`${lines.join("\n")}\n`,
			);

		it("ignores an allowed string, case-insensitively", () => {
			patterns("ugreen");
			allow("UGREEN");
			const sha = commit({ "nas.ts": 'const kind = "ugreen";\n' });
			expect(push(sha).status).toBe(0);
		});

		it("still refuses a line with an allowed string and a real match", () => {
			patterns("ugreen", "my-login-name");
			allow("ugreen");
			const sha = commit({ "nas.ts": "ugreen my-login-name\n" });
			const r = push(sha);
			expect(r.status).toBe(1);
			expect(r.err).toContain("nas.ts");
		});

		it("an allow-list of blanks allows nothing", () => {
			patterns("ugreen");
			allow("", "   ");
			const sha = commit({ "nas.ts": "ugreen\n" });
			expect(push(sha).status).toBe(1);
		});
	});
});

describe("scripts/install-hooks.sh", () => {
	it("sets core.hooksPath", () => {
		commit({ "scripts/hooks/pre-push": "#!/bin/sh\n" });
		const r = spawnSync("sh", [installer], {
			cwd: repo,
			encoding: "utf8",
			env: env(),
		});
		expect(r.status, r.stderr).toBe(0);
		expect(git(["config", "core.hooksPath"])).toBe("scripts/hooks");
	});

	it("says which patterns file it found, also from a linked worktree", () => {
		commit({ "scripts/hooks/pre-push": "#!/bin/sh\n" });
		patterns("my-login-name");
		const wt = join(work, "wt");
		git(["worktree", "add", "-q", "-b", "feature", wt]);
		const r = spawnSync("sh", [installer], {
			cwd: wt,
			encoding: "utf8",
			env: env(),
		});
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain(
			`personal patterns found: ${join(repo, "publish/personal-patterns.local.txt")}`,
		);
		expect(r.stdout).not.toContain("is missing");
	});
});
