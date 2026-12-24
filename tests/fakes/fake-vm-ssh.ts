import { type ChildProcess, spawn } from "node:child_process";
import { PassThrough, type Readable, type Writable } from "node:stream";
// the class itself, by its file: a caller tells ssh's failures apart by it, and the root has no `@neo/shared`
import { NeoError } from "../../packages/shared/dist/index.js";

// The shapes of `RemoteProcess` and friends (packages/host/src/ports.ts), written out here.
interface RemoteExit {
	code: number | null;
	stderr: string;
	failure?: Error;
}
interface RemoteProcess {
	stdin: Writable;
	stdout: Readable;
	exited: Promise<RemoteExit>;
	kill(): void;
}
interface SpawnRemoteOptions {
	target: string;
	command: string[];
}

/**
 * What the machine is like, as far as the file helper cares.
 * - `ok`: a Node this machine's own (the helper really runs, as the user running the test, on this file system).
 * - `missing`: no `node` command (`command -v node` fails).
 * - `old`: a Node 16.
 * - `ssh-down`: ssh itself fails (exit 255) with the stderr in `stderr`.
 * - `hang`: connects and never answers.
 */
export interface FakeVmOptions {
	node?: "ok" | "missing" | "old" | "ssh-down" | "hang";
	/** Where the machine's Node is (the probe says so; the helper runs only when started by this path). */
	nodePath?: string;
	/** What the probe command prints, as it is (a machine that lies). */
	probeReply?: string;
	stderr?: string;
	/** Node that ran the helper lost its `node` after the probe: every helper start exits 127. */
	vanish?: boolean;
	/** A throw for the whole call, like the driver's `resolve` for a stopped machine. */
	refuse?: Error;
	/** A misbehaving machine: this JavaScript runs in `node -e` instead of the helper (after the probe says all is well). */
	rogue?: string;
}

/**
 * A stand-in for `TerminalDriver.spawnRemote` over ssh: it records the command lines and runs the real helper locally
 * with this machine's `node`, so the contract tests exercise the real bootstrap, the real payload and the real
 * protocol; only the ssh transport (account, key, pinned host key) is not there.
 */
export function createFakeVm(options: FakeVmOptions = {}) {
	const calls: string[][] = [];
	const nodePath =
		options.nodePath ?? "/home/dev/.nvm/versions/node/v24.0.0/bin/node";
	const live = new Set<() => void>();
	let started = 0;
	let killed = 0;

	function finished(
		code: number | null,
		stderr: string,
		out: string,
		failure?: Error,
	): RemoteProcess {
		const stdout = new PassThrough();
		const stdin = new PassThrough();
		stdin.resume();
		stdout.end(out);
		return {
			stdin,
			stdout,
			exited: Promise.resolve({ code, stderr, failure }),
			kill: () => {},
		};
	}

	return {
		calls,
		nodePath,
		get started() {
			return started;
		},
		get killed() {
			return killed;
		},
		/** How many helper processes (the fake's ssh connections) are still running. */
		get running() {
			return live.size;
		},
		/** Ends every call that is still running, as a dropped connection would. */
		dropAll() {
			for (const stop of [...live]) stop();
		},
		options,
		driver: {
			async spawnRemote({
				target,
				command,
			}: SpawnRemoteOptions): Promise<RemoteProcess> {
				if (options.refuse) throw options.refuse;
				calls.push([target, ...command]);
				started += 1;
				const [file, ...args] = command;
				const probe =
					file === "sh" && args.join(" ").includes("command -v node");
				if (options.node === "ssh-down") {
					return finished(
						255,
						options.stderr ??
							"ssh: connect to host 10.0.0.2 port 22: Connection refused",
						"",
						// as the real driver says it, with ssh's words in it
						new NeoError(
							"UNAVAILABLE",
							`ssh to the machine failed: ${options.stderr ?? "Connection refused"}`,
						),
					);
				}
				if (probe) {
					if (options.probeReply !== undefined) {
						return finished(0, "", options.probeReply);
					}
					if (options.node === "missing") {
						return finished(0, "", "NEONODE-END\n");
					}
					if (options.node === "old") {
						return finished(
							0,
							"",
							`NEONODE path v16.20.2 ${nodePath}\nNEONODE-END\n`,
						);
					}
					if (options.node === "hang") return hang();
					return finished(
						0,
						"",
						`NEONODE path ${process.version} ${nodePath}\nNEONODE-END\n`,
					);
				}
				if (options.vanish) {
					return finished(127, "sh: 1: node: not found\n", "");
				}
				if (options.node === "hang") return hang();
				// The helper is started by the absolute path the probe found, never by a bare `node`.
				if (file !== nodePath) throw new Error(`unexpected command ${file}`);
				// The command line the remote shell would get: the words are never joined, so nothing can be a second command.
				const child: ChildProcess = spawn(
					process.execPath,
					options.rogue ? ["-e", options.rogue] : args,
					{
						stdio: ["pipe", "pipe", "pipe"],
						env: {
							PATH: process.env.PATH ?? "/usr/bin:/bin",
							HOME: process.env.HOME ?? "/",
						},
					},
				);
				return wrap(child);
			},
		},
	};

	function hang(): RemoteProcess {
		const stdout = new PassThrough();
		const stdin = new PassThrough();
		stdin.resume();
		let done: (exit: RemoteExit) => void = () => {};
		const exited = new Promise<RemoteExit>((resolve) => {
			done = resolve;
		});
		const stop = () => {
			live.delete(stop);
			stdout.end();
			done({ code: null, stderr: "" });
		};
		live.add(stop);
		return {
			stdin,
			stdout,
			exited,
			kill: () => {
				killed += 1;
				stop();
			},
		};
	}

	function wrap(child: ChildProcess): RemoteProcess {
		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.stdin?.on("error", () => {});
		const stop = () => {
			child.stdin?.destroy();
			child.kill();
		};
		live.add(stop);
		const exited = new Promise<RemoteExit>((resolve) => {
			child.once("close", (code) => {
				live.delete(stop);
				resolve({ code, stderr });
			});
		});
		return {
			stdin: child.stdin as Writable,
			stdout: child.stdout as Readable,
			exited,
			kill: () => {
				killed += 1;
				stop();
			},
		};
	}
}

export type FakeVm = ReturnType<typeof createFakeVm>;
