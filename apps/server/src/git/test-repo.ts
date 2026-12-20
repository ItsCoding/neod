import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type GitExec, spawnGit } from "./git.js";

// Tests only: a real git repository on the local disk standing in for the git server, and a `GitExec` that runs the
// real git with the server's URL replaced by that repository. Everything local (ls-tree, cat-file, checkout,
// read-tree) runs exactly as in the deploy job.

const AS_TESTER = ["-c", "user.name=t", "-c", "user.email=t@example.test"];

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", [...AS_TESTER, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

/** A file's content, a link (`{ link: target }`), a submodule entry (`{ gitlink: commit }`), or null to remove the path (a folder too). */
export type RepoFile = string | { link: string } | { gitlink: string } | null;

export class TestRepo {
	readonly bare: string;
	private readonly work: string;

	constructor(base: string) {
		this.bare = join(base, "remote.git");
		this.work = join(base, "author");
		mkdirSync(this.bare, { recursive: true });
		git(this.bare, "init", "-q", "--bare", "-b", "main");
		mkdirSync(this.work, { recursive: true });
		git(this.work, "init", "-q", "-b", "main");
	}

	/** Changes the files, commits and pushes to `main`; returns the commit id. */
	commit(files: Record<string, RepoFile>, message = "change"): string {
		const gitlinks: [string, string][] = [];
		for (const [path, content] of Object.entries(files)) {
			const full = join(this.work, path);
			rmSync(full, { recursive: true, force: true });
			if (content === null) continue;
			mkdirSync(dirname(full), { recursive: true });
			if (typeof content === "string") writeFileSync(full, content);
			else if ("link" in content) symlinkSync(content.link, full);
			else gitlinks.push([path, content.gitlink]);
		}
		git(this.work, "add", "-A");
		for (const [path, commit] of gitlinks)
			git(
				this.work,
				"update-index",
				"--add",
				"--cacheinfo",
				`160000,${commit},${path}`,
			);
		git(this.work, "commit", "-q", "--allow-empty", "-m", message);
		git(this.work, "push", "-q", this.bare, "HEAD:main");
		return git(this.work, "rev-parse", "HEAD");
	}

	/** A blob in the author's object store. */
	blob(content: Buffer | string): string {
		return execFileSync("git", ["hash-object", "-w", "--stdin"], {
			cwd: this.work,
			input: content,
			encoding: "utf8",
		}).trim();
	}

	/** A tree from raw entries (names as bytes: a file system such as APFS cannot hold names that are not UTF-8). */
	tree(
		entries: { mode: string; type: string; oid: string; name: Buffer }[],
	): string {
		const input = Buffer.concat(
			entries.flatMap((e) => [
				Buffer.from(`${e.mode} ${e.type} ${e.oid}\t`),
				e.name,
				Buffer.from([0]),
			]),
		);
		return execFileSync("git", ["mktree", "-z"], {
			cwd: this.work,
			input,
			encoding: "utf8",
		}).trim();
	}

	/** Commits `tree` on top of main and pushes it; the author's work tree is not touched. */
	commitTree(tree: string, message = "raw tree"): string {
		const parent = git(this.work, "rev-parse", "HEAD");
		const commit = git(
			this.work,
			"commit-tree",
			tree,
			"-p",
			parent,
			"-m",
			message,
		);
		git(this.work, "push", "-q", this.bare, `${commit}:refs/heads/main`);
		return commit;
	}

	/** The real git, talking to this repository whatever URL neo passes (`file://`: a real transport, depth honoured). */
	exec(): GitExec {
		return (argv, opts) =>
			spawnGit(
				argv.map((a) =>
					a === "protocol.file.allow=never"
						? "protocol.file.allow=always"
						: /^(ssh|https):\/\//.test(a)
							? `file://${this.bare}`
							: a,
				),
				{ ...opts, env: { ...opts.env, GIT_ALLOW_PROTOCOL: "file" } },
			);
	}
}
