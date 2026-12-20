// The internal git repository that keeps the snapshots of a stack's (or an image project's) files (docs/stack-files.md): a bare
// repository in neo's own state folder, written with plain git plumbing, never through the project folder's own `.git`.
//
// The project folder is untrusted. Git never reads it: file contents are read here, through folders opened one step at a time
// without following a link (files/tree.ts), checked against the id the snapshot set computed, and written as loose objects;
// git only builds the tree and the commit from ids and paths on its standard input. Every call gets a fresh environment
// (`gitEnv`), its own `HOME`, no global or system configuration, no hooks and no fsmonitor, `GIT_DIR` and `GIT_INDEX_FILE` of
// our own, and a working directory outside the project. A commit has no parent: each one is one ref, so deleting the ref and
// running `gc` frees its files.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { openRoot, type PlanItem, PlanReader } from "../files/tree.js";
import { gitEnv, localConfigArgs } from "../git/git.js";
import type { SnapshotFile } from "./files-set.js";

export type FilesGitExec = (
	argv: string[],
	opts: {
		env: Record<string, string>;
		input?: Buffer;
		maxOutput: number;
		timeoutMs: number;
		cwd?: string;
	},
) => Promise<{ code: number; stdout: Buffer; stderr: string }>;

const MAX_STDERR = 64 * 1024;

/** Runs the real `git` with binary-safe standard input and output. Output over `maxOutput` stops the process (code 1, "output too large"). */
export const spawnFilesGit: FilesGitExec = (argv, opts) =>
	new Promise((resolve, reject) => {
		const child = spawn("git", argv, {
			env: opts.env,
			cwd: opts.cwd,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const out: Buffer[] = [];
		let size = 0;
		let stderr = "";
		let timedOut = false;
		let tooLarge = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, opts.timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > opts.maxOutput) {
				tooLarge = true;
				child.kill("SIGKILL");
				return;
			}
			out.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < MAX_STDERR) stderr += chunk.toString("utf8");
		});
		child.stdin.on("error", () => {
			// git exited before it read its input: the exit code says why
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(new Error(`git could not start: ${error.message}`));
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (timedOut) reject(new Error("git took too long and was stopped"));
			else if (tooLarge) {
				resolve({
					code: 1,
					stdout: Buffer.alloc(0),
					stderr: "output too large",
				});
			} else resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr });
		});
		child.stdin.end(opts.input);
	});

export interface FilesRepoOptions {
	/** The bare repository: `<state>/<id>/files.git`. */
	gitDir: string;
	/** The project folder: files are read from here by Node (never by git, which is not told where it is: M-2). */
	workTree: string;
	/** `HOME` of every git call: the stack's state folder. Also the working directory of the calls. */
	home: string;
	/** A private index file, removed after each commit. */
	indexFile: string;
	exec?: FilesGitExec;
	/** The time of a commit's author and committer lines. */
	clock?: () => number;
}

const OBJECT_ID = /^[0-9a-f]{40}$/;
const REF_PREFIX = /^refs\/neo\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*$/;
const REF =
	/^refs\/neo\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const TREE_LINE = /^(\d{6}) blob ([0-9a-f]{40}) +(\d+)\t([\s\S]*)$/;
const GIT_TIMEOUT_MS = 120_000;
const SMALL_OUTPUT = 1024 * 1024;
const LIST_OUTPUT = 64 * 1024 * 1024;

function checkRef(ref: string): string {
	if (!REF.test(ref) || ref.includes("..") || ref.endsWith(".lock")) {
		throw new Error("That is not a snapshot ref");
	}
	return ref;
}
function checkObject(id: string): string {
	if (!OBJECT_ID.test(id)) throw new Error("That is not an object id");
	return id;
}

export class FilesRepo {
	readonly #o: FilesRepoOptions;
	readonly #exec: FilesGitExec;
	readonly #clock: () => number;

	constructor(options: FilesRepoOptions) {
		this.#o = options;
		this.#exec = options.exec ?? spawnFilesGit;
		this.#clock = options.clock ?? Date.now;
	}

	/**
	 * The git calls' environment: spread after `gitEnv`, which refuses `HOME` and `GIT_*` as extras. No `GIT_WORK_TREE`: none
	 * of these commands reads a work tree, so the untrusted project folder is not named to git. `init` is given the
	 * repository folder as an argument instead of `GIT_DIR`.
	 */
	#env(
		extra: Record<string, string> = {},
		repository = true,
	): Record<string, string> {
		return {
			...gitEnv(),
			HOME: this.#o.home,
			...(repository
				? {
						GIT_DIR: this.#o.gitDir,
						GIT_INDEX_FILE: this.#o.indexFile,
					}
				: {}),
			...extra,
		};
	}

	async #git(
		args: string[],
		opts: {
			input?: Buffer;
			maxOutput?: number;
			env?: Record<string, string>;
			repository?: boolean;
		} = {},
	): Promise<Buffer> {
		const result = await this.#exec(
			[...localConfigArgs(), "-c", `safe.directory=${this.#o.gitDir}`, ...args],
			{
				env: this.#env(opts.env, opts.repository ?? true),
				...(opts.input ? { input: opts.input } : {}),
				maxOutput: opts.maxOutput ?? SMALL_OUTPUT,
				timeoutMs: GIT_TIMEOUT_MS,
				cwd: this.#o.home,
			},
		);
		if (result.code !== 0) {
			const line =
				result.stderr
					.split("\n")
					.map((l) => l.trim())
					.find((l) => l !== "") ?? "no message";
			throw new Error(`git ${args[0]} failed: ${line}`);
		}
		return result.stdout;
	}

	/** Makes the repository when it is missing: bare, SHA-1, no templates (no sample hooks), only its owner may enter. */
	async ensure(): Promise<void> {
		await mkdir(this.#o.gitDir, { recursive: true, mode: 0o700 });
		await chmod(this.#o.gitDir, 0o700);
		const made = await access(join(this.#o.gitDir, "HEAD")).then(
			() => true,
			() => false,
		);
		if (!made) {
			await this.#git(
				[
					"init",
					"--bare",
					"--object-format=sha1",
					"--template=",
					"-q",
					this.#o.gitDir,
				],
				{ repository: false },
			);
		}
	}

	/**
	 * Commits `set` (files of the work tree, as `snapshotSet` took them) as one parentless commit on `ref` and returns its id.
	 * A file that is not what the set says (changed size or content, a link in its way) refuses the commit.
	 */
	async commit(
		set: SnapshotFile[],
		message: string,
		ref: string,
	): Promise<string> {
		checkRef(ref);
		await this.#writeBlobs(set);
		const when = `${Math.floor(this.#clock() / 1000)} +0000`;
		try {
			await this.#git(["read-tree", "--empty"]);
			const entries = set
				.map(
					(f) =>
						`${f.executable ? "100755" : "100644"} ${f.oid} 0\t${f.path}\0`,
				)
				.join("");
			await this.#git(["update-index", "--add", "-z", "--index-info"], {
				input: Buffer.from(entries, "utf8"),
			});
			const tree = (await this.#git(["write-tree"])).toString("utf8").trim();
			const commit = (
				await this.#git(["commit-tree", checkObject(tree)], {
					input: Buffer.from(`${message}\n`, "utf8"),
					env: {
						GIT_AUTHOR_NAME: "neo",
						GIT_AUTHOR_EMAIL: "neo@localhost",
						GIT_COMMITTER_NAME: "neo",
						GIT_COMMITTER_EMAIL: "neo@localhost",
						GIT_AUTHOR_DATE: when,
						GIT_COMMITTER_DATE: when,
					},
				})
			)
				.toString("utf8")
				.trim();
			checkObject(commit);
			await this.#git(["update-ref", ref, commit]);
			return commit;
		} finally {
			await rm(this.#o.indexFile, { force: true });
		}
	}

	/** Reads every file through the no-follow chain and stores it as a loose object (once). */
	async #writeBlobs(set: SnapshotFile[]): Promise<void> {
		if (set.length === 0) return;
		const root = await openRoot(this.#o.workTree);
		const reader = new PlanReader(root);
		try {
			const dev = (await root.handle.stat({ bigint: true })).dev;
			for (const file of set) {
				const item: PlanItem = {
					segments: file.path
						.split("/")
						.map((part) => Buffer.from(part, "utf8")),
					dir: false,
					size: file.size,
					mtimeMs: 0,
					mode: 0,
					dev,
				};
				let data: Buffer;
				try {
					const handle = await reader.open(item);
					try {
						data = await handle.readFile();
					} finally {
						await handle.close().catch(() => {});
					}
				} catch {
					throw new Error(`${file.path} changed while it was saved`);
				}
				const header = Buffer.from(`blob ${data.length}\0`);
				const oid = createHash("sha1")
					.update(header)
					.update(data)
					.digest("hex");
				if (data.length !== file.size || oid !== file.oid) {
					throw new Error(`${file.path} changed while it was saved`);
				}
				await this.#storeLoose(oid, header, data);
			}
		} finally {
			await reader.close();
			await root.handle.close().catch(() => {});
		}
	}

	async #storeLoose(oid: string, header: Buffer, data: Buffer): Promise<void> {
		const folder = join(this.#o.gitDir, "objects", oid.slice(0, 2));
		const final = join(folder, oid.slice(2));
		if (
			await access(final).then(
				() => true,
				() => false,
			)
		) {
			return;
		}
		await mkdir(folder, { recursive: true, mode: 0o700 });
		const tmp = join(folder, `tmp_obj_${randomBytes(6).toString("hex")}`);
		await writeFile(tmp, deflateSync(Buffer.concat([header, data])), {
			mode: 0o444,
			flag: "wx",
		});
		await rename(tmp, final);
	}

	/** The files of a commit: path, blob id, size and the execute bit. */
	async listTree(
		commit: string,
	): Promise<Map<string, { oid: string; size: number; executable: boolean }>> {
		const out = await this.#git(
			["ls-tree", "-r", "-l", "-z", "--full-tree", checkObject(commit)],
			{ maxOutput: LIST_OUTPUT },
		);
		const tree = new Map<
			string,
			{ oid: string; size: number; executable: boolean }
		>();
		for (const record of out.toString("utf8").split("\0")) {
			if (record === "") continue;
			const match = TREE_LINE.exec(record);
			if (!match)
				throw new Error("git ls-tree sent a line that does not make sense");
			tree.set(match[4] as string, {
				oid: match[2] as string,
				size: Number(match[3]),
				executable: match[1] === "100755",
			});
		}
		return tree;
	}

	async readBlob(oid: string, maxBytes: number): Promise<Buffer> {
		return this.#git(["cat-file", "blob", checkObject(oid)], {
			maxOutput: maxBytes,
		});
	}

	/** The message a commit was made with (without the newline git adds). */
	async message(commit: string): Promise<string> {
		const raw = (
			await this.#git(["cat-file", "commit", checkObject(commit)])
		).toString("utf8");
		const at = raw.indexOf("\n\n");
		const body = at < 0 ? "" : raw.slice(at + 2);
		return body.endsWith("\n") ? body.slice(0, -1) : body;
	}

	/** The refs under `prefix` (`refs/neo/`, `refs/neo/pre-rollback/`) and the commits they point at. */
	async refs(prefix: string): Promise<Map<string, string>> {
		if (!REF_PREFIX.test(prefix))
			throw new Error("That is not a snapshot ref prefix");
		const out = await this.#git([
			"for-each-ref",
			"--format=%(refname) %(objectname)",
			prefix,
		]);
		const refs = new Map<string, string>();
		for (const line of out.toString("utf8").split("\n")) {
			if (line === "") continue;
			const [ref, id] = line.split(" ");
			if (ref && id && OBJECT_ID.test(id)) refs.set(ref, id);
		}
		return refs;
	}

	async deleteRefs(refs: string[]): Promise<void> {
		if (refs.length === 0) return;
		const lines = refs.map((ref) => `delete ${checkRef(ref)}\n`).join("");
		await this.#git(["update-ref", "--stdin"], { input: Buffer.from(lines) });
	}

	/** Packs what is referenced and drops every object no ref holds. */
	async gc(): Promise<void> {
		await this.#git(["gc", "--prune=now", "--quiet"]);
	}
}
