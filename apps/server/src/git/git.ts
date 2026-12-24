import { spawn } from "node:child_process";
import { remoteCommand } from "@neo/host";
import { NeoError, type ParsedGitUrl } from "@neo/shared";
import type { PinnedAddress } from "./pin.js";

// Every git child of neo (D15): a fixed environment, fixed safety options, the server address pinned after the SSRF
// check, one argv element per user value, and `--` before the positional ones. Nothing here goes through a shell except
// the `GIT_SSH_COMMAND` string, which git itself hands to `sh -c`: every word in it is quoted, and the only values in
// it are neo-generated paths, a validated host name and the pinned address.

export const GIT_HOME = "/var/lib/neo";
const COMMIT_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
export const isCommitId = (value: string): boolean => COMMIT_RE.test(value);

/** `PATH`, `HOME`, `LANG` and the D15 switches; `extra` carries the per-call keys (`GIT_SSH_COMMAND`, `GIT_ASKPASS`, ...). */
export function gitEnv(
	extra: Record<string, string> = {},
): Record<string, string> {
	const env: Record<string, string> = {
		PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
		HOME: GIT_HOME,
		LANG: "C.UTF-8",
		GIT_ALLOW_PROTOCOL: "https:ssh",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_LFS_SKIP_SMUDGE: "1",
	};
	for (const [key, value] of Object.entries(extra)) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.startsWith("NEO_"))
			throw new NeoError("INVALID", "not a valid environment variable name");
		if (Object.hasOwn(env, key) && key !== "GIT_ASKPASS")
			throw new NeoError("INVALID", `${key} is set by neod`);
		if (value.includes("\0"))
			throw new NeoError("INVALID", "an environment value contains NUL");
		env[key] = value;
	}
	return env;
}

/** The `-c` options of every git call (also the local ones that reach no server). */
export function localConfigArgs(): string[] {
	return [
		"-c",
		"protocol.file.allow=never",
		"-c",
		"core.hooksPath=/dev/null",
		"-c",
		"http.followRedirects=false",
		"-c",
		"submodule.recurse=false",
		"-c",
		"credential.helper=",
		// G1-6b: the git directory is neo's own (state folder), these are a second line
		"-c",
		"core.fsmonitor=false",
		"-c",
		"protocol.ext.allow=never",
	];
}

/** The `-c` options of every git call, plus the pin of an https server. */
export function gitConfigArgs(url: ParsedGitUrl, pin: PinnedAddress): string[] {
	const args = localConfigArgs();
	if (url.kind === "https")
		args.push("-c", `http.curloptResolve=${url.host}:${pin.port}:${pin.ip}`);
	return args;
}

// G1-6b: no `clone`. A checkout is `init` of a git directory in neo's state folder plus `fetch`, both with explicit
// `GIT_DIR`/`GIT_WORK_TREE` (`checkoutEnv`), so no `.git` is ever made in the project folder.
export type GitOp = "ls-remote" | "fetch" | "checkout";

export interface GitArgvOptions {
	url: ParsedGitUrl;
	pin: PinnedAddress;
	/** `ls-remote`, `fetch`: the branch or tag, as validated by `GitRef`. */
	ref?: string;
	/** `checkout`: a full commit id. */
	commit?: string;
	/** `fetch`: a full ref (`refs/heads/main`) to fetch into `refs/neo/target`, or a commit id. */
	fetchRef?: string;
}

/** A positional value may never be read as an option (D1): refused here as well as by the schemas. */
function plain(value: string | undefined, what: string): void {
	if (value === undefined) return;
	if (value.startsWith("-") || /[\0\s]/.test(value))
		throw new NeoError("INVALID", `${what} is not valid`);
}

/** The argv of one git call (after `git`). */
export function gitArgv(op: GitOp, o: GitArgvOptions): string[] {
	plain(o.url.normalised, "the repository URL");
	plain(o.ref, "the branch");
	plain(o.fetchRef, "the ref");
	const base = gitConfigArgs(o.url, o.pin);
	const url = o.url.normalised;
	switch (op) {
		case "ls-remote": {
			if (!o.ref) throw new NeoError("INVALID", "ls-remote needs a ref");
			return [
				...base,
				"ls-remote",
				"--",
				url,
				`refs/heads/${o.ref}`,
				`refs/tags/${o.ref}`,
				`refs/tags/${o.ref}^{}`,
			];
		}
		case "fetch": {
			if (!o.fetchRef)
				throw new NeoError("INVALID", "fetch needs a ref or a commit");
			const spec = isCommitId(o.fetchRef)
				? o.fetchRef
				: `+${o.fetchRef}:refs/neo/target`;
			return [
				...base,
				"fetch",
				"--depth",
				"50",
				"--no-recurse-submodules",
				"--no-tags",
				"--",
				url,
				spec,
			];
		}
		case "checkout": {
			if (!o.commit || !isCommitId(o.commit))
				throw new NeoError("INVALID", "checkout needs a full commit id");
			return [...base, "checkout", "--force", "--detach", o.commit, "--"];
		}
	}
}

/** `ssh` options shared by every neo git/ssh call. */
const SSH_FIXED = [
	"-F",
	"/dev/null",
	"-o",
	"IdentitiesOnly=yes",
	"-o",
	"BatchMode=yes",
	"-o",
	"StrictHostKeyChecking=yes",
	"-o",
	"GlobalKnownHostsFile=/dev/null",
	"-o",
	"CheckHostIP=no",
	"-o",
	"PasswordAuthentication=no",
	"-o",
	"KbdInteractiveAuthentication=no",
	"-o",
	"ForwardAgent=no",
	"-o",
	"ClearAllForwardings=yes",
	"-o",
	"ProxyCommand=none",
	"-o",
	"ProxyJump=none",
	"-o",
	"ConnectTimeout=15",
	"-o",
	"LogLevel=ERROR",
];

/** The `known_hosts` name of a host key: ssh looks up `HostKeyAlias` as it is (no brackets, no port). */
export const hostKeyAlias = (host: string, port: number): string =>
	port === 22 ? host : `[${host}]:${port}`;

/**
 * `GIT_SSH_COMMAND`: the key file, the known_hosts file neo wrote from its table, the pinned address as `HostName`
 * (git adds `-p <port>` and `git@<host>` itself, so ssh connects to the pinned address and checks the key of the NAME).
 */
export function sshCommand(o: {
	keyFile: string | null;
	knownHostsFile: string;
	host: string;
	port: number;
	ip: string;
}): string {
	const words = [
		"ssh",
		...SSH_FIXED,
		...(o.keyFile ? ["-i", o.keyFile] : ["-o", "IdentityFile=none"]),
		"-o",
		`UserKnownHostsFile=${o.knownHostsFile}`,
		"-o",
		`HostKeyAlias=${hostKeyAlias(o.host, o.port)}`,
		"-o",
		`HostName=${o.ip}`,
		"-o",
		`Port=${o.port}`,
	];
	return remoteCommand(...words);
}

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
	/** stdout was longer than the call's limit and was cut (a reader that needs all of it must refuse). */
	truncated?: boolean;
}

export interface GitRunOptions {
	env: Record<string, string>;
	cwd?: string;
	timeoutMs: number;
	signal?: AbortSignal;
	/** How much of stdout is kept (default 1 MiB). */
	maxOutput?: number;
	/** Every line of stderr (git prints its progress there), for the job log. */
	onLine?: (line: string) => void;
}

/** How git is run; tests replace it. */
export type GitExec = (
	argv: string[],
	opts: GitRunOptions,
) => Promise<GitResult>;

const MAX_OUTPUT = 1024 * 1024;

export const spawnGit: GitExec = (argv, opts) =>
	new Promise((resolve, reject) => {
		const child = spawn("git", argv, {
			env: opts.env,
			cwd: opts.cwd,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let pending = "";
		let timedOut = false;
		let truncated = false;
		const maxOut = opts.maxOutput ?? MAX_OUTPUT;
		const kill = () => child.kill("SIGKILL");
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, opts.timeoutMs);
		const onAbort = () => kill();
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		if (opts.signal?.aborted) kill();
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			// once a chunk is dropped nothing later is kept: a cut output never has a hole in the middle
			if (!truncated && stdout.length + chunk.length <= maxOut) stdout += chunk;
			else truncated = true;
		});
		child.stderr.on("data", (chunk: string) => {
			if (stderr.length < MAX_OUTPUT) stderr += chunk;
			if (!opts.onLine) return;
			pending += chunk;
			const parts = pending.split(/[\r\n]+/);
			pending = parts.pop() ?? "";
			for (const line of parts) if (line.trim() !== "") opts.onLine(line);
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			reject(
				new NeoError("UNAVAILABLE", `git could not start: ${error.message}`),
			);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			if (pending.trim() !== "") opts.onLine?.(pending);
			if (timedOut) {
				reject(
					new NeoError("UNAVAILABLE", "git took too long and was stopped"),
				);
				return;
			}
			resolve({
				code: code ?? 1,
				stdout,
				stderr,
				...(truncated ? { truncated } : {}),
			});
		});
	});

/** Runs git; a non-zero exit is a NeoError whose message is a cleaned-up line of stderr. */
export async function runGit(
	exec: GitExec,
	argv: string[],
	opts: GitRunOptions,
): Promise<GitResult> {
	const result = await exec(argv, opts);
	if (result.code !== 0)
		throw new NeoError("UNAVAILABLE", gitFailure(result.stderr));
	return result;
}

/** A line a person can act on, from git's and ssh's stderr. Never contains the key file path or a token. */
export function gitFailure(stderr: string): string {
	const text = stderr.trim();
	if (
		/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(
			text,
		)
	) {
		if (/has changed|IDENTIFICATION HAS CHANGED/i.test(text))
			return "The host key of the git server changed. Remove the old key under Settings > Keys & tokens > Known hosts if this is expected.";
		return "The host key of the git server is not trusted yet. Test the access and confirm its fingerprint.";
	}
	if (/Permission denied \(publickey/i.test(text))
		return "The server refused the deploy key. Add the public key to the repository as a read-only deploy key.";
	if (
		/Authentication failed|could not read Username|terminal prompts disabled/i.test(
			text,
		)
	)
		return "The repository needs a login: it is private, or the token is wrong.";
	if (
		/Repository not found|does not appear to be a git repository|not found/i.test(
			text,
		)
	)
		return "The repository was not found, or the key may not read it.";
	if (/Could not resolve host/i.test(text))
		return "The git server's name could not be resolved.";
	if (/Connection (refused|timed out)|timed out|No route to host/i.test(text))
		return "The git server did not answer.";
	if (/Remote branch .* not found|couldn't find remote ref/i.test(text))
		return "The branch or tag does not exist in the repository.";
	const last = text
		.split("\n")
		.filter((l) => l.trim() !== "")
		.at(-1);
	return (last ?? "git failed")
		.replace(/\/[^\s'"]*neo-key-[^\s'"]*/g, "<key>")
		.slice(0, 300);
}
