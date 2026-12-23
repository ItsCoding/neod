import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import {
	type GitAccessResult,
	NeoError,
	type ParsedGitUrl,
	parseGitUrl,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import type { SecretStore } from "../secrets/store.js";
import {
	fingerprintsInFile,
	recordNewHostKeys,
	seedKnownHosts,
} from "../vault/knownhosts.js";
import type { DeployKeys, KeyOwner } from "./deploy-key.js";
import {
	type GitExec,
	gitArgv,
	gitEnv,
	gitFailure,
	isCommitId,
	localConfigArgs,
	runGit,
	spawnGit,
	sshCommand,
} from "./git.js";
import { type PinDeps, type PinnedAddress, resolvePinned } from "./pin.js";

const LS_REMOTE_MS = 30_000;
const SCAN_MS = 15_000;
const GIT_MS = 10 * 60_000;
const LOCAL_MS = 60_000;

/** How `ssh-keyscan` is run (a seam for tests). */
export type ScanExec = (
	ip: string,
	port: number,
	timeoutMs: number,
) => Promise<string>;

const spawnScan: ScanExec = (ip, port, timeoutMs) =>
	new Promise((resolve, reject) => {
		const child = spawn(
			"/usr/bin/ssh-keyscan",
			["-T", "10", "-t", "ed25519,ecdsa,rsa", "-p", String(port), ip],
			{
				env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		let out = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (c: string) => {
			if (out.length < 65_536) out += c;
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(
				new NeoError(
					"UNAVAILABLE",
					`ssh-keyscan could not start: ${e.message}`,
				),
			);
		});
		child.on("close", () => {
			clearTimeout(timer);
			resolve(out);
		});
	});

export interface GitSourceDeps {
	db: Db;
	secrets: SecretStore;
	keys: DeployKeys;
	clock: () => number;
	/** Where private folders (key file, known_hosts, askpass script) are made. */
	tmpDir?: () => string;
	exec?: GitExec;
	scan?: ScanExec;
	pin?: PinDeps;
}

/** The repository a call is about. */
export interface RepoSpec {
	url: string;
	branch: string;
	auth: "none" | "deployKey" | "token";
	allowLan: boolean;
	/** Whose deploy key (auth `deployKey`) and token (auth `token`). */
	owner: KeyOwner | null;
}

export interface PrepareInput extends RepoSpec {
	stackId: string;
	projectDir: string;
	/** The git directory, outside the project folder (`StackLayout.gitDir`, in neo's state). */
	gitDir: string;
	composeFile: string;
}

/**
 * G1-6b: the environment of every git call on a stack's checkout. `GIT_DIR` and `GIT_WORK_TREE` are explicit, so git
 * never looks for a `.git` in the project folder (where a container with a writable bind could plant a config,
 * hooks or refs); the git directory lives in neo's state folder (0700 neo, refused as a bind source).
 */
export function checkoutEnv(
	env: Record<string, string>,
	gitDir: string,
	projectDir: string,
): Record<string, string> {
	return { ...env, GIT_DIR: gitDir, GIT_WORK_TREE: projectDir };
}

/** G1-8 m-30: what the owner reads when the commit a stop would put back cannot be had, and the way out. */
const KEEP_GONE = (keep: string) =>
	`The deployed commit ${keep.slice(0, 12)} cannot be fetched from the repository any more, so a stop of this deploy could not put it back; nothing was changed in the project folder. Delete the stack and create it again to deploy from the repository as it is now`;

/** A git directory that has been set up (`git init` ran). */
const isRepo = (gitDir: string): boolean => existsSync(join(gitDir, "HEAD"));

/** `rm -rf` that stays on one file system and never follows a link (coreutils walks with openat/nofollow). */
function removeTree(path: string): void {
	const args =
		process.platform === "linux"
			? ["-rf", "--one-file-system", "--", path]
			: ["-rf", "-x", "--", path];
	const r = spawnSync("rm", args, {
		stdio: "ignore",
		env: { PATH: "/usr/bin:/bin" },
	});
	if (r.status !== 0 || existsSync(path) || isLink(path))
		throw new NeoError(
			"UNAVAILABLE",
			`The old git folder ${path} could not be removed`,
		);
}

const isLink = (path: string): boolean => {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
};

interface Remote {
	url: ParsedGitUrl;
	pin: PinnedAddress;
	/** The environment of the git child (key, known_hosts, askpass). */
	env: Record<string, string>;
}

/** A token belongs to https, a deploy key to ssh; the other pairings are refused before anything is looked up. */
function assertAuthFits(auth: RepoSpec["auth"], url: ParsedGitUrl): void {
	if (auth === "token" && url.kind !== "https")
		throw new NeoError(
			"INVALID",
			"A token works with https:// repositories only",
		);
	if (auth === "deployKey" && url.kind !== "ssh")
		throw new NeoError(
			"INVALID",
			"A deploy key works with ssh repositories only",
		);
}

const REF_LINE = /^([0-9a-f]{40}|[0-9a-f]{64})\t(\S+)$/;

/** The commit a ref points to, from `ls-remote refs/heads/<r> refs/tags/<r> refs/tags/<r>^{}` (a branch wins). */
export function pickRef(
	output: string,
	ref: string,
): { sha: string; fullRef: string } | null {
	let head: { sha: string; fullRef: string } | null = null;
	let tag: { sha: string; fullRef: string } | null = null;
	let peeled: string | null = null;
	for (const line of output.split("\n")) {
		const m = REF_LINE.exec(line.trim());
		if (!m) continue;
		const [, sha, name] = m as unknown as [string, string, string];
		if (name === `refs/heads/${ref}`) head = { sha, fullRef: name };
		else if (name === `refs/tags/${ref}`) tag = { sha, fullRef: name };
		else if (name === `refs/tags/${ref}^{}`) peeled = sha;
	}
	if (head) return head;
	if (tag) return { sha: peeled ?? tag.sha, fullRef: tag.fullRef };
	return null;
}

/**
 * Git as the stack engine uses it: access test, head, and the clone/fetch/checkout of a deploy. Every call resolves
 * and judges the server's address once (`resolvePinned`) and pins the child to it (D15); a deploy key lives in a file
 * only while the call runs; the token of an https repository reaches git through a generated `GIT_ASKPASS` script
 * and the environment of that one child.
 */
export class GitSource {
	private readonly exec: GitExec;
	private readonly scan: ScanExec;

	constructor(private readonly deps: GitSourceDeps) {
		this.exec = deps.exec ?? spawnGit;
		this.scan = deps.scan ?? spawnScan;
	}

	private tmp(): string {
		const base = (this.deps.tmpDir ?? tmpdir)();
		mkdirSync(base, { recursive: true, mode: 0o700 });
		return base;
	}

	/** Runs `fn` with a prepared remote: pinned address, key file, known_hosts, askpass. All of it is removed afterwards. */
	private async withRemote<T>(
		spec: RepoSpec,
		fn: (remote: Remote) => Promise<T>,
	): Promise<T> {
		const url = parseGitUrl(spec.url);
		assertAuthFits(spec.auth, url);
		const pin = await resolvePinned(
			url,
			{ allowLan: spec.allowLan },
			this.deps.pin,
		);
		const dir = mkdtempSync(join(this.tmp(), "neo-git-"));
		try {
			const extra: Record<string, string> = {};
			const finish = (keyFile: string | null) => {
				if (url.kind === "ssh") {
					const known = join(dir, "known_hosts");
					const trusted = seedKnownHosts(this.deps.db, url.host, pin.port);
					if (trusted === "")
						throw new NeoError(
							"CONFLICT",
							`The host key of ${url.host} is not trusted yet; test the access in the stack's settings and confirm its fingerprint`,
						);
					writeFileSync(known, trusted, { mode: 0o600 });
					extra.GIT_SSH_COMMAND = sshCommand({
						keyFile,
						knownHostsFile: known,
						host: url.host,
						port: pin.port,
						ip: pin.ip,
					});
				}
				if (spec.auth === "token") {
					const owner = spec.owner;
					const token =
						owner?.kind === "stack"
							? this.deps.secrets.get(`stack/${owner.stackId}/git-token`)
							: null;
					if (!token)
						throw new NeoError(
							"NOT_FOUND",
							"There is no access token stored for this stack",
						);
					const script = join(dir, "askpass");
					writeFileSync(
						script,
						'#!/bin/sh\ncase "$1" in\n\tUsername*) printf \'%s\\n\' "x-access-token" ;;\n\t*) printf \'%s\\n\' "$GIT_TOKEN_VALUE" ;;\nesac\n',
						{ mode: 0o700 },
					);
					extra.GIT_ASKPASS = script;
					extra.GIT_TOKEN_VALUE = token.reveal();
				}
				return fn({ url, pin, env: gitEnv(extra) });
			};
			if (spec.auth === "deployKey") {
				if (url.kind !== "ssh")
					throw new NeoError(
						"INVALID",
						"A deploy key works with ssh repositories only",
					);
				if (!spec.owner)
					throw new NeoError("NOT_FOUND", "There is no deploy key yet");
				return await this.deps.keys.withKeyFile(spec.owner, (file) =>
					finish(file),
				);
			}
			return await finish(null);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	private async lsRemote(
		remote: Remote,
		branch: string,
		signal?: AbortSignal,
	): Promise<{ sha: string; fullRef: string }> {
		const result = await runGit(
			this.exec,
			gitArgv("ls-remote", { url: remote.url, pin: remote.pin, ref: branch }),
			{ env: remote.env, timeoutMs: LS_REMOTE_MS, signal },
		);
		const found = pickRef(result.stdout, branch);
		if (!found)
			throw new NeoError(
				"NOT_FOUND",
				`The branch or tag ${branch} does not exist in the repository`,
			);
		return found;
	}

	/** Host keys of an ssh repository: trusted ones, or (once, for the owner to confirm) what the server offers. */
	private async hostKeys(
		url: ParsedGitUrl,
		pin: PinnedAddress,
		trust: { host: boolean; fingerprints: string[] },
	): Promise<
		| { fingerprint: string; known: boolean; recorded?: boolean }
		| {
				error: string;
				fingerprint: string;
				fingerprints: string[];
				changedSinceSeen?: true;
		  }
	> {
		const known = fingerprintsInFile(
			seedKnownHosts(this.deps.db, url.host, pin.port),
		);
		const first = known[0];
		if (first) return { fingerprint: first, known: true };
		const scanned = await this.scan(pin.ip, pin.port, SCAN_MS);
		const offered = fingerprintsInFile(scanned);
		const offer = offered[0];
		if (!offer)
			throw new NeoError(
				"UNAVAILABLE",
				`${url.host} did not offer an ssh host key`,
			);
		// Trust needs the fingerprints the owner looked at: `trustHost` alone trusts nothing, and a second scan that
		// offers any key the owner did not see is refused (the answer then shows what is offered now).
		if (!trust.host || trust.fingerprints.length === 0)
			return {
				fingerprint: offer,
				fingerprints: offered,
				error: `Confirm the host key of ${url.host}: ${offered.join(", ")}`,
			};
		if (offered.some((fp) => !trust.fingerprints.includes(fp)))
			return {
				fingerprint: offer,
				fingerprints: offered,
				error: "The host key changed since you looked; test again",
				changedSinceSeen: true,
			};
		const added = recordNewHostKeys(
			this.deps.db,
			this.deps.clock(),
			url.host,
			pin.port,
			scanned,
		);
		return { fingerprint: offer, known: true, recorded: added > 0 };
	}

	/** The access test of the wizard and the Settings tab. Never throws for an unreachable repository: it answers. */
	async testAccess(
		spec: RepoSpec & { trustHost?: boolean; trustFingerprints?: string[] },
	): Promise<GitAccessResult> {
		let url: ParsedGitUrl;
		try {
			url = parseGitUrl(spec.url);
		} catch (error) {
			return { ok: false, head: null, error: (error as Error).message };
		}
		// declared outside the try: a key recorded by this call is reported (and audited) even when the access test
		// fails after it (no deploy key on the repository yet, a missing branch)
		let hostKey: GitAccessResult["hostKey"];
		try {
			assertAuthFits(spec.auth, url);
			if (url.kind === "ssh") {
				const pin = await resolvePinned(
					url,
					{ allowLan: spec.allowLan },
					this.deps.pin,
				);
				const keys = await this.hostKeys(url, pin, {
					host: spec.trustHost === true,
					fingerprints: spec.trustFingerprints ?? [],
				});
				if ("error" in keys)
					return {
						ok: false,
						head: null,
						error: keys.error,
						hostKey: {
							fingerprint: keys.fingerprint,
							known: false,
							host: url.host,
							fingerprints: keys.fingerprints,
							...(keys.changedSinceSeen ? { changedSinceSeen: true } : {}),
						},
					};
				hostKey = keys;
			}
			if (
				spec.auth === "deployKey" &&
				(!spec.owner || !this.deps.keys.hasPrivate(spec.owner))
			)
				return {
					ok: false,
					head: null,
					error:
						"There is no deploy key yet; make one and add its public part to the repository",
					...(hostKey ? { hostKey } : {}),
				};
			const head = await this.withRemote(spec, async (remote) => {
				return (await this.lsRemote(remote, spec.branch)).sha;
			});
			return { ok: true, head, error: null, ...(hostKey ? { hostKey } : {}) };
		} catch (error) {
			return {
				ok: false,
				head: null,
				error:
					error instanceof NeoError ? error.message : gitFailure(String(error)),
				...(hostKey ? { hostKey } : {}),
			};
		}
	}

	/** The head of the branch or tag (`ls-remote`, 30 s). */
	async head(spec: RepoSpec, signal?: AbortSignal): Promise<string> {
		return this.withRemote(
			spec,
			async (remote) => (await this.lsRemote(remote, spec.branch, signal)).sha,
		);
	}

	/**
	 * Inside the deploy job: fetch (into neo's git folder, made on first use), then `checkout --detach` of the commit (the
	 * given one, or the head of the branch). A commit with a link that leaves the checkout is refused before it is checked
	 * out (`assertLinksInside`); a compose path that leaves the checkout is refused after. `target.keep` is the commit a
	 * stopped deploy puts back (G1-7 I-16): it is fetched by id when the object store lacks it, and when it cannot be,
	 * the deploy stops before the checkout, with the folder untouched.
	 */
	async prepare(
		input: PrepareInput,
		ctx: { log(line: string): void; signal: AbortSignal },
		target: { commit?: string | null; keep?: string | null },
	): Promise<{ commit: string }> {
		if (target.commit && !isCommitId(target.commit))
			throw new NeoError("INVALID", "not a valid commit id");
		if (target.keep && !isCommitId(target.keep))
			throw new NeoError("INVALID", "not a valid commit id");
		return this.withRemote(input, async (remote) => {
			const env = checkoutEnv(remote.env, input.gitDir, input.projectDir);
			const run = (argv: string[], timeoutMs = GIT_MS) =>
				runGit(this.exec, argv, {
					env,
					cwd: input.projectDir,
					timeoutMs,
					signal: ctx.signal,
					onLine: ctx.log,
				});
			const local = (argv: string[]) =>
				runGit(this.exec, [...localConfigArgs(), ...argv], {
					env,
					cwd: input.projectDir,
					timeoutMs: LOCAL_MS,
					signal: ctx.signal,
				});
			const opts = { url: remote.url, pin: remote.pin };
			// the head is asked first: its id says the object format of a git folder made now (m-25)
			const found = target.commit
				? null
				: await this.lsRemote(remote, input.branch, ctx.signal);
			const format =
				(target.commit ?? found?.sha ?? "").length === 64 ? "sha256" : "sha1";
			mkdirSync(input.projectDir, { recursive: true });
			if (!isRepo(input.gitDir)) {
				// G1-6b: a checkout made before the git directory moved out keeps its `.git` in the project folder, where a
				// container may have written it. It is never used: it is removed (m-24: by `rm`, which does not follow links
				// or cross mounts while a container may swap a folder below it) and the objects are fetched again.
				const legacy = join(input.projectDir, ".git");
				if (existsSync(legacy) || isLink(legacy)) {
					ctx.log(
						"git: the git folder moves out of the project folder (fetched again)",
					);
					removeTree(legacy);
				} else if (readdirSync(input.projectDir).length > 0)
					// m-26: a folder at a git stack's path is neo's (`create` refuses existing folders): a restored stack
					// folder whose state folder is gone is adopted; the checkout below writes the tracked files, the rest stays
					ctx.log(
						"git: the project folder has files but no git folder: it is adopted",
					);
				mkdirSync(dirname(input.gitDir), { recursive: true, mode: 0o700 });
				await local(["init", "-q", `--object-format=${format}`]);
			} else {
				const have = (
					await local(["rev-parse", "--show-object-format"])
				).stdout.trim();
				if (have !== format)
					throw new NeoError(
						"CONFLICT",
						`The repository now uses ${format} commit ids and the checkout ${have}; delete and re-create the stack`,
					);
			}
			ctx.log(`git: fetching ${remote.url.normalised} (${input.branch})`);
			let commit: string;
			if (found) {
				await run(gitArgv("fetch", { ...opts, fetchRef: found.fullRef }));
				commit = (
					await local(["rev-parse", "--verify", "refs/neo/target^{commit}"])
				).stdout.trim();
			} else {
				commit = target.commit as string;
			}
			if (!isCommitId(commit))
				throw new NeoError("UNAVAILABLE", "git gave no commit id");
			const has = async (id: string) =>
				(
					await this.exec(
						[...localConfigArgs(), "cat-file", "-e", `${id}^{commit}`],
						{ env, cwd: input.projectDir, timeoutMs: LOCAL_MS },
					)
				).code === 0;
			// A rollback or an approval names its commit: it is in the object store from the earlier checkout, or fetched.
			if (!(await has(commit)))
				await run(gitArgv("fetch", { ...opts, fetchRef: commit }));
			// G1-7 I-16: the commit a stop puts back must be here before anything in the folder changes
			const keep = target.keep;
			if (keep && keep !== commit && !(await has(keep))) {
				try {
					await run(gitArgv("fetch", { ...opts, fetchRef: keep }));
				} catch (error) {
					throw new NeoError(
						"UNAVAILABLE",
						`${KEEP_GONE(keep)} (${(error as Error).message})`,
					);
				}
				if (!(await has(keep)))
					throw new NeoError("UNAVAILABLE", KEEP_GONE(keep));
			}
			// a ref keeps it reachable: git's automatic gc never prunes the commit a stop goes back to
			if (keep) await local(["update-ref", "refs/neo/keep", keep]);
			// G1-6 C-5: the links of the commit are judged in the object store, before one of them is in the folder
			await assertLinksInside(
				this.exec,
				commit,
				input.projectDir,
				env,
				ctx.signal,
			);
			await run(gitArgv("checkout", { ...opts, commit }), LOCAL_MS);
			ctx.log(`git: checked out ${commit.slice(0, 12)}`);
			await fixTrackedModes(
				this.exec,
				commit,
				input.projectDir,
				env,
				ctx.log,
				ctx.signal,
			);
			assertComposeInside(input.projectDir, input.composeFile);
			return { commit };
		});
	}
}

/**
 * G1-6 C-5: the containers of the deployed revision bind into the project folder, and Docker resolves a bind source
 * again at every container start. A commit is only ever checked out when none of its links leaves the checkout: the
 * tree is listed and every link (mode 120000) is followed through the tree like the kernel would follow it once checked
 * out. An absolute target, one above the repository, one into `.git`, or one through a link that is in the folder but
 * not in the commit refuses the commit (INVALID) before anything is written.
 */
export async function assertLinksInside(
	exec: GitExec,
	commit: string,
	projectDir: string,
	env: Record<string, string>,
	signal?: AbortSignal,
): Promise<void> {
	const opts = { env, cwd: projectDir, timeoutMs: LOCAL_MS, signal };
	const listed = await exec(
		[...localConfigArgs(), "ls-tree", "-r", "-t", "-z", "--full-tree", commit],
		{ ...opts, maxOutput: TREE_LIST_MAX },
	);
	if (listed.code !== 0)
		throw new NeoError("UNAVAILABLE", gitFailure(listed.stderr));
	if (listed.truncated)
		throw new NeoError(
			"INVALID",
			"The commit has too many files for neod to check its links; it is refused",
		);
	// G1-7 C-6: git's output is read as UTF-8, and a name that is not valid UTF-8 would be read as U+FFFD (two names
	// then collide in the map and one link is never judged). Such a commit is refused; so is a name with U+FFFD itself.
	if (listed.stdout.includes(BAD_UTF8))
		throw new NeoError(
			"INVALID",
			"The commit has a file name that is not valid UTF-8; it is refused",
		);
	const tree = parseTree(listed.stdout);
	const links = [...tree].filter(([, e]) => e.mode === LINK_MODE);
	if (links.length > MAX_LINKS)
		throw new NeoError(
			"INVALID",
			`The commit has more than ${MAX_LINKS} links; it is refused`,
		);
	const targets = new Map<string, string>();
	for (const [path, entry] of links) {
		const blob = await runGit(
			exec,
			[...localConfigArgs(), "cat-file", "blob", entry.oid],
			{ ...opts, maxOutput: MAX_TARGET * 4 },
		);
		// m-21: the kernel refuses a link target over PATH_MAX - 1 bytes; a cut or undecodable one is never judged
		// G1-8 C-8: git and the kernel end a target at a NUL (`..\0` is checked out as `..`); no control character at all
		if (
			blob.truncated ||
			blob.stdout.includes(BAD_UTF8) ||
			CONTROL.test(blob.stdout) ||
			Buffer.byteLength(blob.stdout) > MAX_TARGET
		)
			throw new NeoError(
				"INVALID",
				`The commit has a link ${shown(path)} whose target is too long, not valid UTF-8 or holds a control character; it is refused`,
			);
		targets.set(path, blob.stdout);
	}
	const onDisk = (path: string): "link" | "other" => {
		try {
			return lstatSync(join(projectDir, path)).isSymbolicLink()
				? "link"
				: "other";
		} catch {
			return "other";
		}
	};
	for (const [path] of links) {
		const why = linkProblem(tree, targets, path, onDisk);
		if (why)
			throw new NeoError(
				"INVALID",
				`The commit has a link ${shown(path)} -> ${shown(targets.get(path) ?? "")} that leaves the repository (${why}); a git stack cannot carry it, because Docker follows it when it mounts the folder. It is refused`,
			);
	}
}

/** The last line of a deploy that stopped before the stack had ever run: there is no commit to go back to. */
export const NOTHING_DEPLOYED_LINE =
	"git: nothing was deployed yet; the project folder is filled by the first deploy that runs";

/**
 * G1-6 C-5: puts the project folder back when a deploy stops before its model became the deployed one (approval,
 * INVALID, CONFLICT, a failed pull, hook or `up`): to `commit`, the commit the running containers were made from, or,
 * when no deploy ever got that far, to no tracked files at all. Local only, no server is asked: `prepare` made sure
 * the commit is in the object store (`refs/neo/keep`). Its links are judged again (a commit deployed before this check
 * existed). A commit that is missing or fails the check is NOT replaced by an empty tree (G1-7 I-16): the folder stays
 * and the error says so. Untracked files (what containers wrote) stay.
 */
export async function restoreCheckout(
	exec: GitExec,
	projectDir: string,
	gitDir: string,
	commit: string | null,
	log: (line: string) => void,
): Promise<void> {
	if (commit !== null && !isCommitId(commit))
		throw new NeoError("INVALID", "not a valid commit id");
	// no git directory yet (or a checkout from before G1-6b, migrated by the next `prepare`): nothing neo checked out
	if (!isRepo(gitDir)) return;
	const env = checkoutEnv(gitEnv(), gitDir, projectDir);
	const opts = { env, cwd: projectDir, timeoutMs: LOCAL_MS };
	const run = (argv: string[]) =>
		runGit(exec, [...localConfigArgs(), ...argv], opts);
	const target = commit;
	if (target) {
		// G1-7 I-16: a checkout is never emptied under a running stack. `prepare` made sure the commit is here; when it is
		// not, or a commit from before the link check fails it, the folder is left as it is and the job says so.
		const present = await exec(
			[...localConfigArgs(), "cat-file", "-e", `${target}^{commit}`],
			opts,
		);
		if (present.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				`${target.slice(0, 12)} is not in the checkout any more; the project folder was left as it is`,
			);
		// still there (the deploy stopped before its checkout): what containers changed in tracked files is kept
		const head = await exec(
			[...localConfigArgs(), "rev-parse", "--verify", "HEAD^{commit}"],
			opts,
		);
		if (head.code === 0 && head.stdout.trim() === target) return;
		try {
			await assertLinksInside(exec, target, projectDir, env);
		} catch (error) {
			if (!(error instanceof NeoError) || error.code !== "INVALID") throw error;
			throw new NeoError(
				"INVALID",
				`${error.message}; the project folder was left as it is`,
			);
		}
		await run(["checkout", "--force", "--detach", target, "--"]);
		log(`git: the project folder is back at ${target.slice(0, 12)}`);
		await fixTrackedModes(exec, target, projectDir, env, log);
		return;
	}
	const format = (
		await run(["rev-parse", "--show-object-format"])
	).stdout.trim();
	const empty = EMPTY_TREE[format];
	if (!empty)
		throw new NeoError(
			"UNAVAILABLE",
			`git uses an object format neod does not know (${format.slice(0, 20)})`,
		);
	await run(["read-tree", "--reset", "-u", empty]);
	log(NOTHING_DEPLOYED_LINE);
}

const MODE_LOG_MAX = 10;

/**
 * `O_PATH` (Linux, the same value on x86_64 and arm64; Node does not export it): a descriptor that names an inode
 * without opening it, so a device, FIFO or tty a container put at a tracked path is never opened for I/O.
 */
export const O_PATH = 0o10000000;

/** The system calls `fixTrackedModes` makes, so a test can stand in for what only Linux has. */
export interface ModeOps {
	/** false where the `/proc` check cannot be made: the modes are then not set at all */
	available: boolean;
	realpath(path: string): string;
	open(path: string, flags: number): number;
	/** Where the descriptor really points (the kernel's answer, not the path that was asked for). */
	fdPath(fd: number): string;
	/** Changes the mode of the inode the descriptor names (an `O_PATH` descriptor cannot `fchmod`). */
	chmod(fd: number, mode: number): void;
}

const linuxModeOps: ModeOps = {
	available: existsSync("/proc/self/fd"),
	realpath: (path) => realpathSync(path),
	open: (path, flags) => openSync(path, flags),
	fdPath: (fd) => readlinkSync(`/proc/self/fd/${fd}`),
	chmod: (fd, mode) => chmodSync(`/proc/self/fd/${fd}`, mode),
};
let modeOps: ModeOps = linuxModeOps;
/** For tests on a system without `/proc`: swaps the calls for all later checkouts; returns the way back. */
export function useModeOps(ops: ModeOps): () => void {
	const before = modeOps;
	modeOps = ops;
	return () => {
		modeOps = before;
	};
}

/**
 * neo runs with `UMask=0077`, so a checkout comes out as 700 folders and 600 files, which a container that runs as
 * another user cannot read after `COPY`. After a checkout the tracked content of the project folder gets normal modes:
 * files 0644 (0755 for git mode 100755), every folder that holds tracked content 0755 (a setgid bit is cleared, never
 * requested: the deploy job runs with `RestrictSUIDSGID=yes`, which refuses any chmod whose mode has a 0o6000 bit with
 * EPERM). Not touched:
 * the project folder itself, untracked files and folders (what containers wrote), links (tracked or in the way of a
 * tracked path: nothing is followed, a path below a link is skipped) and submodule folders. A mode that cannot be set
 * (a tracked file is missing, EPERM) is logged and never fails the deploy. Each entry is opened with `O_PATH |
 * O_NOFOLLOW` (nothing is ever opened for I/O), must be a plain file or folder, and must really be at
 * `<real project folder>/<path>` according to `/proc/self/fd`, so a folder in the path swapped for a link meanwhile
 * does not redirect the change; the mode is set through `/proc/self/fd`. Linux only: without `/proc` nothing is set.
 */
export async function fixTrackedModes(
	exec: GitExec,
	commit: string,
	projectDir: string,
	env: Record<string, string>,
	log: (line: string) => void,
	signal?: AbortSignal,
	ops: ModeOps = modeOps,
): Promise<void> {
	const failures: string[] = [];
	const fail = (path: string, why: string) =>
		failures.push(`${shown(path)} (${why})`);
	if (!ops.available) {
		log(
			"git: the modes of the checkout were not set (this system has no /proc to pin the files by)",
		);
		return;
	}
	try {
		const listed = await exec(
			[
				...localConfigArgs(),
				"ls-tree",
				"-r",
				"-t",
				"-z",
				"--full-tree",
				commit,
			],
			{
				env,
				cwd: projectDir,
				timeoutMs: LOCAL_MS,
				signal,
				maxOutput: TREE_LIST_MAX,
			},
		);
		if (
			listed.code !== 0 ||
			listed.truncated ||
			listed.stdout.includes(BAD_UTF8)
		) {
			log(
				"git: the modes of the checkout could not be set (the file list is not usable)",
			);
			return;
		}
		const realRoot = ops.realpath(projectDir);
		const sound = new Set<string>([""]);
		for (const [path, entry] of parseTree(listed.stdout)) {
			const parts = path.split("/");
			if (
				parts.some(
					(p) =>
						p === "" || p === "." || p === ".." || p.toLowerCase() === ".git",
				)
			) {
				fail(path, "not a plain path");
				continue;
			}
			const slash = path.lastIndexOf("/");
			if (!sound.has(slash < 0 ? "" : path.slice(0, slash))) continue;
			let want: number;
			if (entry.type === "tree") want = 0o755;
			else if (entry.type === "blob" && entry.mode === "100755") want = 0o755;
			else if (entry.type === "blob" && entry.mode === "100644") want = 0o644;
			else continue;
			const dir = entry.type === "tree";
			let fd: number | null = null;
			try {
				// O_PATH: no driver open, no read, never blocks; whatever a container put there is only looked at
				fd = ops.open(
					join(projectDir, path),
					O_PATH | constants.O_NOFOLLOW | (dir ? constants.O_DIRECTORY : 0),
				);
				const st = fstatSync(fd);
				if (dir ? !st.isDirectory() : !st.isFile()) continue;
				// the descriptor pins the inode; a folder in the path swapped for a link meanwhile shows here
				const at = ops.fdPath(fd);
				if (at !== `${realRoot}/${path}`) {
					// still inside the project folder: the entry was removed (" (deleted)") or renamed since the open
					fail(
						path,
						at.startsWith(`${realRoot}/`)
							? "moved while the modes were set"
							: "not inside the project folder",
					);
					continue;
				}
				// exactly `want`: a mode with setuid/setgid in it is refused (EPERM) under the job's RestrictSUIDSGID=yes,
				// even for a bit that is already set; chmod with plain bits clears it, which that filter allows
				if ((st.mode & 0o7777) !== want) ops.chmod(fd, want);
				if (dir) sound.add(path);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				// a link in place of a file or folder is not an error: O_PATH | O_NOFOLLOW opens the link itself and the
				// fstat check skips it; ENOTDIR (O_DIRECTORY on a link) and ELOOP (the test stand-in) are skipped quietly
				if (code !== "ELOOP" && !(dir && code === "ENOTDIR"))
					fail(path, code ?? "failed");
			} finally {
				if (fd !== null) closeSync(fd);
			}
		}
	} catch (error) {
		if (signal?.aborted) throw error;
		failures.push(`(${(error as Error).message})`);
	}
	if (failures.length > 0)
		log(
			`git: the modes of ${failures.length} path${failures.length === 1 ? "" : "s"} could not be set: ${failures.slice(0, MODE_LOG_MAX).join(", ")}${failures.length > MODE_LOG_MAX ? ", ..." : ""}`,
		);
}

/** Mode of a symbolic link in a git tree. */
const LINK_MODE = "120000";
const MAX_LINKS = 5000;
const MAX_HOPS = 40;
const MAX_TARGET = 4095;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find them
const CONTROL = /[\u0000-\u001f\u007f]/;
/** What Node's UTF-8 decoder puts in place of bytes that are not UTF-8. */
const BAD_UTF8 = "�";
const TREE_LIST_MAX = 64 * 1024 * 1024;
/** The empty tree of each object format (git knows it without storing it). */
const EMPTY_TREE: Record<string, string> = {
	sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
	sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

/** A path or link target as it is shown in a message (control characters made visible, cut at 200). */
const shown = (text: string): string =>
	JSON.stringify(text.slice(0, 200)).slice(1, -1);

export interface TreeEntry {
	mode: string;
	type: string;
	oid: string;
}

/** `git ls-tree -r -t -z` output: path -> mode, type, object id. */
export function parseTree(out: string): Map<string, TreeEntry> {
	const entries = new Map<string, TreeEntry>();
	for (const record of out.split("\0")) {
		if (record === "") continue;
		const tab = record.indexOf("\t");
		const [mode, type, oid] = record.slice(0, Math.max(tab, 0)).split(" ");
		if (tab < 0 || !mode || !type || !oid || !/^[0-9a-f]{40,64}$/.test(oid))
			throw new NeoError(
				"UNAVAILABLE",
				"git gave a tree listing neod cannot read",
			);
		const path = record.slice(tab + 1);
		if (entries.has(path))
			throw new NeoError(
				"INVALID",
				"The commit lists a file name twice; it is refused",
			);
		entries.set(path, { mode, type, oid });
	}
	return entries;
}

/**
 * Where the link `link` of a commit leads once checked out, followed through the commit's tree the way the kernel follows
 * it (component by component; a link's target starts from the folder that holds the link; `..` after a link goes up
 * from where the link led, not from where it was written). Returns why it is refused, or null when it stays inside the
 * checkout and outside `.git`. A component the commit does not have is looked at in the folder (`onDisk`): a link there
 * (a container may have made it) is refused, and so is `..` after such a component, whatever it is today.
 */
export function linkProblem(
	tree: ReadonlyMap<string, TreeEntry>,
	targets: ReadonlyMap<string, string>,
	link: string,
	onDisk: (path: string) => "link" | "other" = () => "other",
): string | null {
	const stack = link.split("/").slice(0, -1);
	const first = targets.get(link);
	if (first === undefined) return "its target could not be read";
	if (first === "") return "its target is empty";
	if (CONTROL.test(first)) return "its target holds a control character";
	if (first.startsWith("/")) return "its target is an absolute path";
	let queue = first.split("/");
	let hops = 1;
	while (queue.length > 0) {
		const part = queue.shift() as string;
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (stack.length === 0) return "it leads above the repository";
			const here = stack.join("/");
			const type = tree.get(here)?.type;
			if (type !== "tree")
				return `it goes up from ${shown(here)}, which is not a folder of the commit`;
			stack.pop();
			continue;
		}
		if (stack.length === 0 && part === ".git") return "it leads into .git";
		const path = [...stack, part].join("/");
		const entry = tree.get(path);
		// G1-7 m-20: a submodule's folder is untracked space (git leaves it empty, containers may fill it)
		if (entry?.type === "commit")
			return `it goes into ${shown(path)}, a submodule folder git does not fill`;
		if (entry?.mode === LINK_MODE) {
			hops += 1;
			if (hops > MAX_HOPS) return "it is part of a loop of links";
			const next = targets.get(path);
			if (next === undefined || next === "" || CONTROL.test(next))
				return `it passes through ${shown(path)}, a link neod cannot read`;
			if (next.startsWith("/"))
				return `it passes through ${shown(path)}, a link to an absolute path`;
			queue = [...next.split("/"), ...queue];
			continue;
		}
		if (!entry && onDisk(path) === "link")
			return `it passes through ${shown(path)}, a link in the folder that is not in the commit`;
		stack.push(part);
	}
	return null;
}

/**
 * The compose file of a checkout must exist and, after every symlink is followed, still be inside the project
 * folder and outside `.git`. A repository cannot make neo read (or deploy) a file from elsewhere on the host.
 */
export function assertComposeInside(
	projectDir: string,
	composeFile: string,
): void {
	if (!existsSync(composeFile))
		throw new NeoError(
			"INVALID",
			"The compose file is not in the repository at this commit",
		);
	const root = realpathSync(projectDir);
	const real = realpathSync(composeFile);
	if (!real.startsWith(root + sep) || real.startsWith(join(root, ".git") + sep))
		throw new NeoError(
			"INVALID",
			"The compose file is a link that leaves the repository; it is refused",
		);
}
