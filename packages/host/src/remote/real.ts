import {
	type ChildProcess,
	type SpawnOptions,
	spawn as spawnChild,
} from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { RemoteContainerName, RemotePath } from "@neo/shared";
import {
	parseBrowse,
	parseDisks,
	parseProjects,
	parseStandalone,
	parseTest,
} from "./parse.js";
import {
	classifySshFailure,
	makeSshFiles,
	parseKeyscan,
	parseRsyncVersion,
	rsyncPullArgs,
	rsyncPushArgs,
	rsyncShell,
	rsyncVersionOk,
	sshArgv,
	sshOptions,
} from "./ssh.js";
import {
	BROWSE_SCRIPT,
	COMMAND_SCRIPT,
	COMPOSE_SCRIPT,
	CONTAINER_SCRIPT,
	DF_SCRIPT,
	DIRS_SCRIPT,
	dockerExecCommand,
	MOVE_SCRIPT,
	PROJECTS_SCRIPT,
	STANDALONE_SCRIPT,
	scriptCommand,
	TEST_SCRIPT,
} from "./templates.js";
import {
	type RemoteConn,
	RemoteError,
	type RemoteExecOptions,
	type RemoteExecResult,
	type RemoteHostKey,
	type RemoteServerDriver,
	type RemoteTransferIo,
} from "./types.js";

export type SpawnFn = (
	file: string,
	args: string[],
	options: SpawnOptions,
) => ChildProcess;

export interface RealRemoteOptions {
	/** `child_process.spawn` (tests give their own). */
	spawn?: SpawnFn;
	/** The folder the private temporary folders are made in (default: `RUNTIME_DIRECTORY`, else the temp dir). */
	baseDir?: string;
	/** `PATH` of the programs (default: the server's own). */
	path?: string;
}

/** Lines that only ssh prints when it ends with 255 (a command's own output does not start like this). */
const SSH_OWN_WORDS =
	/^(ssh: |command-line: |Received disconnect|Connection (to .* )?(closed|reset|timed out)|client_loop|kex_|Bad configuration|Could not resolve|Unable to negotiate|channel \d+:)/m;

const STDOUT_MAX = 4 * 1024 * 1024;
/** The host key types a scan asks for, one connection each, the strongest first (the order of `preferred` in the server service). */
const SCAN_KEY_TYPES = ["ed25519", "ecdsa", "rsa"] as const;
/** The line `ssh-keyscan` prints for a server that spoke ssh at all: `# host:22 SSH-2.0-OpenSSH_10.0`. */
const SSH_BANNER = /^# \S+ SSH-/m;
const STDERR_KEEP = 16 * 1024;
const SHORT_MS = 60_000;
/** After the program exited the pipes may still hold the last bytes: this long is waited for them. */
const END_GRACE_MS = 2000;

interface RunSpec {
	file: string;
	args: string[];
	/** Standard input as text (a script) or a stream. */
	script?: string;
	stdin?: Readable;
	/** Where standard output goes; without it the output is kept (up to `STDOUT_MAX`). */
	stdout?: Writable;
	onStdoutLine?: (line: string) => void;
	onStderrLine?: (line: string) => void;
	signal?: AbortSignal | undefined;
	timeoutMs?: number;
	stderrMaxBytes?: number;
}

interface RunOut {
	code: number | null;
	stdout: Buffer;
	stderr: string;
}

export function createRealRemote(
	options: RealRemoteOptions = {},
): RemoteServerDriver {
	const spawn: SpawnFn = options.spawn ?? spawnChild;
	// ssh and rsync get a PATH and nothing else: no agent socket, no proxy settings, no locale surprises
	const env = {
		PATH: options.path ?? process.env.PATH ?? "/usr/bin:/bin",
		LC_ALL: "C",
	};

	function run(spec: RunSpec): Promise<RunOut> {
		return new Promise((resolve, reject) => {
			const stdinMode =
				spec.script !== undefined || spec.stdin ? "pipe" : "ignore";
			let child: ChildProcess;
			try {
				child = spawn(spec.file, spec.args, {
					env,
					stdio: [stdinMode, "pipe", "pipe"],
				});
			} catch (error) {
				reject(error);
				return;
			}
			const chunks: Buffer[] = [];
			let kept = 0;
			let tail = Buffer.alloc(0);
			const keep = Math.max(1, spec.stderrMaxBytes ?? STDERR_KEEP);
			let aborted = false;
			const lineReader = (cb: ((line: string) => void) | undefined) => {
				let rest = "";
				return (data: Buffer) => {
					if (!cb) return;
					rest += data.toString("utf8");
					const lines = rest.split(/\r\n|\n|\r/);
					rest = lines.pop() ?? "";
					for (const line of lines) if (line !== "") cb(line);
					if (rest.length > 4096) rest = rest.slice(-4096);
				};
			};
			const outLines = lineReader(spec.onStdoutLine);
			const errLines = lineReader(spec.onStderrLine);
			const ended: Promise<void>[] = [];
			const follow = (stream: NodeJS.ReadableStream | null | undefined) =>
				new Promise<void>((done) => {
					if (!stream) return done();
					stream.on("end", done);
					stream.on("close", done);
					stream.on("error", () => done());
				});
			if (spec.stdout) {
				child.stdout?.pipe(spec.stdout, { end: false });
				spec.stdout.on("error", () => child.kill());
			} else
				child.stdout?.on("data", (data: Buffer) => {
					outLines(data);
					if (kept < STDOUT_MAX) {
						chunks.push(data);
						kept += data.length;
					}
				});
			ended.push(follow(child.stdout));
			child.stderr?.on("data", (data: Buffer) => {
				errLines(data);
				tail = Buffer.concat([tail, data]);
				if (tail.length > keep) tail = tail.subarray(tail.length - keep);
			});
			ended.push(follow(child.stderr));
			if (child.stdin) {
				child.stdin.on("error", () => {});
				if (spec.script !== undefined) child.stdin.end(spec.script);
				else if (spec.stdin) {
					spec.stdin.on("error", () => child.kill());
					spec.stdin.on("close", () => {
						if (!(spec.stdin as { readableEnded?: boolean }).readableEnded)
							child.kill();
					});
					spec.stdin.pipe(child.stdin);
				}
			}
			const signals = [
				spec.signal,
				spec.timeoutMs ? AbortSignal.timeout(spec.timeoutMs) : undefined,
			].filter((s): s is AbortSignal => s !== undefined);
			const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
			const onAbort = () => {
				aborted = true;
				child.kill("SIGTERM");
				setTimeout(() => child.kill("SIGKILL"), 5000).unref();
			};
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			child.on("error", (error) => {
				signal?.removeEventListener("abort", onAbort);
				reject(
					new RemoteError(
						"failed",
						`could not run ${spec.file}: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "it is not installed" : error.message}`,
					),
				);
			});
			child.on("close", (code) => {
				signal?.removeEventListener("abort", onAbort);
				const grace = new Promise<void>((done) => {
					setTimeout(done, END_GRACE_MS).unref();
				});
				void Promise.race([Promise.all(ended).then(() => {}), grace]).then(() =>
					resolve({
						code: aborted ? null : code,
						stdout: Buffer.concat(chunks),
						stderr: tail.toString("utf8"),
					}),
				);
			});
		});
	}

	const needKey = (conn: RemoteConn) => {
		if (!conn.hostKey)
			throw new RemoteError(
				"host-key-unknown",
				"the host key of this server is not trusted yet",
			);
	};

	/** One remote command line through ssh. A failure of ssh itself (exit 255) is thrown as the kind it is. */
	async function ssh(
		conn: RemoteConn,
		remote: string,
		extra: Omit<RunSpec, "file" | "args">,
	): Promise<RunOut> {
		needKey(conn);
		const files = await makeSshFiles(conn, options.baseDir);
		try {
			const out = await run({
				file: "ssh",
				args: sshArgv(conn, files, remote),
				...extra,
			});
			// 255 is ssh's own failure code, but a command on the server may exit with it too: it is ssh's when what was printed is
			// something ssh says (a kind it knows, or its `ssh:` prefix and the lines of its protocol errors)
			if (out.code === 255 && out.stderr.trim() !== "") {
				const failure = classifySshFailure(out.stderr);
				if (failure.kind !== "failed" || SSH_OWN_WORDS.test(out.stderr))
					throw failure;
			}
			return out;
		} finally {
			await files.dispose();
		}
	}

	const script = (
		conn: RemoteConn,
		body: string,
		args: string[],
		signal?: AbortSignal,
		timeoutMs = SHORT_MS,
	) =>
		ssh(conn, scriptCommand(args), {
			script: body,
			signal,
			timeoutMs,
		});

	const failed = (out: RunOut, what: string): RemoteError => {
		// a line that docker repeats (the same error for each container) is told once
		const said = [
			...new Set(
				out.stderr
					.replace(/[^\x20-\x7e\n]/g, "?")
					.split("\n")
					.map((line) => line.trim())
					.filter((line) => line !== ""),
			),
		]
			.slice(-2)
			.join("; ")
			.slice(0, 300);
		return new RemoteError(
			"failed",
			`${what}${said ? `: ${said}` : ` (code ${out.code})`}`,
		);
	};

	async function transfer(
		conn: RemoteConn,
		program: string,
		build: (shell: string) => string[],
		io: RemoteTransferIo,
	): Promise<{ code: number | null }> {
		needKey(conn);
		const files = await makeSshFiles(conn, options.baseDir);
		try {
			const shell = rsyncShell(sshOptions(conn, files));
			const out = await run({
				file: program,
				args: build(shell),
				signal: io.signal,
				onStdoutLine: io.onLine,
				onStderrLine: io.onLine,
			});
			// 255 is what rsync ends with when its ssh failed (a refused key, a changed host key, no connection). Any other code is
			// rsync's own (23: files it could not read, `Permission denied (13)` among them): the caller words it, it is not ssh's.
			if (out.code === 255) {
				const kind = classifySshFailure(out.stderr);
				if (kind.kind !== "failed") throw kind;
			}
			return { code: out.code };
		} finally {
			await files.dispose();
		}
	}

	return {
		async localRsync() {
			try {
				const out = await run({
					file: "rsync",
					args: ["--version"],
					timeoutMs: 10_000,
				});
				return (
					out.code === 0 &&
					rsyncVersionOk(parseRsyncVersion(out.stdout.toString("utf8")))
				);
			} catch {
				return false;
			}
		},

		async scanHostKeys(address, port, signal) {
			// ssh-keyscan opens one connection per key type, and sshd 9.8 and newer (Debian 13) counts every connection that ends
			// before a login against the sender; enough of them in a short time and it resets the next ones, the backup's own
			// among them ("kex_exchange_identification: Connection reset by peer"). So the types are asked for one at a time,
			// the strongest first, and the first that answers is enough (the owner is shown, and trusts, the strongest one).
			for (const type of SCAN_KEY_TYPES) {
				let out: RunOut;
				try {
					out = await run({
						file: "ssh-keyscan",
						args: ["-T", "10", "-p", String(port), "-t", type, "--", address],
						signal,
						timeoutMs: 30_000,
					});
				} catch (error) {
					if (error instanceof RemoteError) throw error;
					throw new RemoteError("failed", "ssh-keyscan did not run");
				}
				const text = out.stdout.toString("utf8");
				const keys: RemoteHostKey[] = parseKeyscan(text);
				if (keys.length > 0) return keys;
				// no ssh banner at all: nothing answered on that port, another key type would not change it
				if (!SSH_BANNER.test(`${text}\n${out.stderr}`)) break;
			}
			throw new RemoteError(
				"unreachable",
				`${address} did not offer an ssh host key on port ${port}`,
			);
		},

		async test(conn, signal) {
			const out = await script(conn, TEST_SCRIPT, [], signal, 90_000);
			if (out.code !== 0)
				throw failed(out, "the server did not answer the test");
			return parseTest(out.stdout.toString("utf8"));
		},

		async browse(conn, path, signal) {
			const out = await script(conn, BROWSE_SCRIPT, [path ?? ""], signal);
			if (out.code !== 0)
				throw failed(
					out,
					path
						? `${path} cannot be opened`
						: "the home folder cannot be opened",
				);
			try {
				return parseBrowse(out.stdout);
			} catch (error) {
				throw new RemoteError("failed", (error as Error).message);
			}
		},

		async disks(conn, paths, signal) {
			// only absolute, plain paths reach the script (as quoted arguments, after the header of the script that reads `$@`)
			if (
				paths.length > 50 ||
				!paths.every((p) => RemotePath.safeParse(p).success)
			)
				throw new RemoteError("failed", "not a valid path");
			const out = await script(conn, DF_SCRIPT, [...paths], signal);
			if (out.code !== 0) throw failed(out, "the server did not answer df");
			return parseDisks(out.stdout.toString("utf8"));
		},

		async directories(conn, paths, sudo, signal) {
			// only absolute, plain paths reach the script (as quoted arguments); what it prints is checked against them again
			if (
				paths.length > 200 ||
				!paths.every((p) => RemotePath.safeParse(p).success)
			)
				throw new RemoteError("failed", "not a valid path");
			if (paths.length === 0) return [];
			const out = await script(
				conn,
				DIRS_SCRIPT,
				[sudo ? "sudo" : "", ...paths],
				signal,
			);
			if (out.code !== 0) throw failed(out, "the server did not answer");
			const printed = new Set(out.stdout.toString("utf8").split("\n"));
			return paths.filter((p) => printed.has(p));
		},

		async projects(conn, dockerSudo, signal) {
			const out = await script(
				conn,
				PROJECTS_SCRIPT,
				dockerSudo ? ["sudo"] : [""],
				signal,
				90_000,
			);
			if (out.code !== 0) throw failed(out, "docker did not answer");
			return parseProjects(out.stdout.toString("utf8"));
		},

		async standalone(conn, dockerSudo, signal) {
			const out = await script(
				conn,
				STANDALONE_SCRIPT,
				dockerSudo ? ["sudo"] : [""],
				signal,
				90_000,
			);
			if (out.code !== 0) throw failed(out, "docker did not answer");
			return parseStandalone(out.stdout.toString("utf8"));
		},

		async container(conn, spec, signal) {
			// the name is checked again here: nothing else reaches the script as a container name
			if (!RemoteContainerName.safeParse(spec.name).success)
				throw new RemoteError("failed", "not a valid container name");
			const out = await ssh(
				conn,
				scriptCommand([spec.sudo ? "sudo" : "", spec.name, spec.action]),
				{ script: CONTAINER_SCRIPT, signal, timeoutMs: 10 * 60_000 },
			);
			if (out.code === null) throw new RemoteError("failed", "it was stopped");
			if (out.code !== 0)
				throw failed(
					out,
					`docker ${spec.action} of the container ${spec.name} failed`,
				);
		},

		async command(conn, line, signal) {
			const out = await ssh(conn, scriptCommand([line]), {
				script: COMMAND_SCRIPT,
				signal,
				stderrMaxBytes: 2048,
			});
			const text = `${out.stdout.toString("utf8")}${out.stderr}`
				// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters of a command's output are removed
				.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
				.trim();
			return { code: out.code, output: text.slice(-1000) };
		},

		async compose(conn, spec, signal) {
			const out = await ssh(
				conn,
				scriptCommand([
					spec.sudo ? "sudo" : "",
					spec.project,
					spec.action,
					...(spec.services ?? []),
				]),
				{ script: COMPOSE_SCRIPT, signal, timeoutMs: 10 * 60_000 },
			);
			if (out.code === null) throw new RemoteError("failed", "it was stopped");
			if (out.code !== 0)
				throw failed(
					out,
					`docker compose ${spec.action} of ${spec.project} failed`,
				);
		},

		async moveAside(conn, spec, signal) {
			const out = await ssh(
				conn,
				scriptCommand([spec.sudo ? "sudo" : "", spec.from, spec.to]),
				{ script: MOVE_SCRIPT, signal, timeoutMs: SHORT_MS },
			);
			if (out.code === null) throw new RemoteError("failed", "it was stopped");
			if (out.code !== 0)
				throw failed(out, `${spec.from} could not be moved aside`);
		},

		pull(conn, spec, io) {
			return transfer(
				conn,
				"rsync",
				(shell) => rsyncPullArgs(conn, shell, spec),
				io,
			);
		},

		push(conn, spec, io) {
			return transfer(
				conn,
				"rsync",
				(shell) => rsyncPushArgs(conn, shell, spec),
				io,
			);
		},

		async exec(
			conn: RemoteConn,
			container: string,
			argv: string[],
			opts: RemoteExecOptions & { sudo: boolean },
		): Promise<RemoteExecResult> {
			const remote = dockerExecCommand(container, argv, {
				sudo: opts.sudo,
				interactive: opts.stdin !== undefined,
			});
			const out = await ssh(conn, remote, {
				...(opts.stdin ? { stdin: opts.stdin } : {}),
				...(opts.stdout ? { stdout: opts.stdout } : {}),
				signal: opts.signal,
				...(opts.stderrMaxBytes !== undefined
					? { stderrMaxBytes: opts.stderrMaxBytes }
					: {}),
			});
			return { code: out.code, stderr: out.stderr };
		},
	};
}
