import {
	type ChildProcess,
	execFile,
	spawn as spawnChild,
} from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { type IPty, spawn } from "@lydell/node-pty";
import { NeoError, SessionId, tmuxName, VSCODE } from "@neo/shared";
import {
	CLAUDE_READ_SCRIPT,
	CLAUDE_READ_TIMEOUT_MS,
	checkClaudeRead,
	claudeReadArgs,
	parseClaudeRead,
} from "../claude-read.js";
import {
	driveScript,
	PASTE_SCRIPT,
	parsePasteAnswer,
	pasteArgs,
} from "../paste.js";
import type {
	AttachOptions,
	HostSshIdentity,
	PinnedSshTarget,
	PtyAttachment,
	RemoteExit,
	RemoteSession,
	ResolvedTerminalTarget,
	TerminalDriver,
	TerminalSpec,
	TerminalTargetResolver,
} from "../ports.js";
import { chunkOf, writePty } from "../pty.js";
import { remoteCommand } from "../quote.js";
import { makeSshFiles, parseHostKey, sshOptions } from "../remote/ssh.js";
import {
	collectBytes,
	collectScript,
	SOCKET_PATH,
	SOCKET_PATH_MAX,
	type Tunnel,
} from "../script.js";

/** The host's tmux settings (installed by the installer) and a VM's (written there by the enrolment, relative to its home). */
export const HOST_TMUX_CONF = "/usr/share/neo/tmux.conf";
export const VM_TMUX_CONF = ".config/neo/tmux.conf";
const tmuxWords = (conf: string) => ["tmux", "-u", "-L", "neo", "-f", conf];

/**
 * tmux settings that must hold in a server that was started before they were added to `install/tmux.conf` (an upgraded
 * host, a machine enrolled earlier): neo sets them on the running server when it creates a session and on its first
 * attach to a target, so nothing has to be restarted (the owner's sessions live on). Each one is also a line of
 * `install/tmux.conf` (a test keeps the two in step).
 *
 * - `set-clipboard external`: tmux passes its own copies (copy mode, `set-buffer -w`, `load-buffer -w -`) on to the terminal
 *   as OSC 52, which is how a copy in the browser terminal reaches neo's clipboard history. Not `on`: with `on` tmux also
 *   answers an OSC 52 read query from any program in the pane with its top paste buffer (checked on tmux 3.5a), and a
 *   query must never be answered. It is tmux's default; setting it explicitly also undoes an `on` set by hand. The outer
 *   TERM is xterm-256color, whose built-in terminal-features already include `clipboard`.
 */
export const TMUX_LIVE_SETTINGS: ReadonlyArray<readonly [string, string]> = [
	["set-clipboard", "external"],
];

/**
 * Appends a line to a machine's copy of the tmux settings unless it is there (the copy is only read when its tmux server
 * starts, which a new session of neo always follows with the live settings above; this keeps the file honest too).
 */
const ENSURE_CONF_LINE =
	'[ -f "$2" ] || exit 0; grep -qxF "$1" "$2" || printf \'%s\\n\' "$1" >> "$2"';
const LOGIN_USER = /^[a-z_][a-z0-9_.-]*$/;
const SSH_PORT = 22;
/** How much of a remote command's standard error is kept (for a message about why it failed). */
const REMOTE_STDERR_BYTES = 64 * 1024;
const ONE_SHOT_TIMEOUT_MS = 15_000;
const DRAIN_TIMEOUT_MS = 3000;
/** `ssh` itself failed (connection or authentication), as opposed to the remote command. */
const SSH_FAILED = 255;
const HOST_KEY_CHANGED =
	/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .+ has changed|Host key verification failed/;
/** What a shell says when a command does not exist. */
const COMMAND_NOT_FOUND = 127;

export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface RealTerminalOptions {
	/** `NEO_LOGIN_USER`: the account neo logs in as over ssh to localhost. */
	loginUser: string;
	identity: HostSshIdentity;
	/** Turns a machine name into an address (2b.6). The app can also hand it over later with `useResolver`. */
	resolver?: TerminalTargetResolver;
	/** Runs a command without a terminal. Defaults to `execFile`; a seam for tests. */
	exec?: (file: string, args: string[]) => Promise<ExecResult>;
	/** Starts a command under a pseudo-terminal. Defaults to node-pty; a seam for tests. */
	spawnPty?: typeof spawn;
	/** Starts a command with pipes (the paste upload feeds its standard input). Defaults to `child_process.spawn`; a seam for tests. */
	spawnProcess?: (file: string, args: string[]) => ChildProcess;
	/** Where the key files of a box's terminal are made (a private folder inside); `RUNTIME_DIRECTORY`, else the temp folder. */
	pinnedKeyDir?: string;
}

const execFileResult = (file: string, args: string[]): Promise<ExecResult> =>
	new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{ timeout: ONE_SHOT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error && typeof error.code !== "number") reject(error);
				else resolve({ code: Number(error?.code ?? 0), stdout, stderr });
			},
		);
	});

// name:created:attached:command:path. tmux has already replaced ':' and '.' in the name, and a name never has
// control characters; the path is last and absolute.
const LIST_FORMAT =
	"#{session_name}:#{session_created}:#{session_attached}:#{pane_current_command}:#{pane_current_path}";
const LIST_LINE = /^([^:]+):(\d+):(\d+):(.*?):((?:\/.*)?)$/;

const NO_SERVER = /no server running|error connecting to/;

/** Where a target is reached: this host over ssh to localhost, or a machine the resolver knows. */
interface Endpoint {
	host: string;
	port: number;
	user: string;
	/** The name host keys are kept under; null for the host (its own address). */
	alias: string | null;
	tmux: string[];
	vm: boolean;
	/** A box: reached with its own key and its pinned host key (see `ResolvedTerminalTarget.pinned`). */
	pinned?: PinnedSshTarget;
	/** The terminal target id of a machine (what the resolver knows it by). */
	target?: string;
}

/** Where `sshArgs` connects: the address, the account and the name the host key is trusted under. */
export type SshEndpoint = Pick<Endpoint, "host" | "port" | "user" | "alias"> & {
	/** A box: ssh trusts this host key and no other (the fixed strict options of `sshOptions`). */
	pinned?: Pick<PinnedSshTarget, "hostKey">;
};

const BOX_ADDRESS = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;

/**
 * The arguments of one `ssh` call with the vault's key (shared with the host shell, `host-exec.ts`): no ssh config, the one key,
 * pinned host keys, no prompts.
 */
export function sshArgs(
	ep: SshEndpoint,
	files: { keyFile: string; knownHostsFile: string },
	tty: boolean,
	/** The command to run; none for a forward (`-N`, in `extra`). */
	remote: string | undefined,
	/** More ssh options, before the destination. */
	extra: string[] = [],
	/** A long transfer: a dead connection is noticed within about a minute instead of never. */
	keepAlive = false,
): string[] {
	if (ep.pinned) {
		// A box: the options of every ssh call to another server (remote/ssh.ts): strict host key checking against the one line of
		// the known_hosts file, no agent, no forwarding. `--` keeps the address from being read as an option.
		return [
			...sshOptions({ port: ep.port, hostKey: ep.pinned.hostKey }, files),
			...(tty ? ["-tt"] : []),
			...extra,
			"-l",
			ep.user,
			"--",
			ep.host,
			...(remote === undefined ? [] : [remote]),
		];
	}
	return [
		...(tty ? ["-tt"] : []),
		// Neither a user nor a system ssh config: only what is listed here.
		"-F",
		"/dev/null",
		"-p",
		String(ep.port),
		"-o",
		"IdentitiesOnly=yes",
		...(ep.alias ? ["-o", `HostKeyAlias=${ep.alias}`] : []),
		"-o",
		"StrictHostKeyChecking=accept-new",
		"-o",
		`UserKnownHostsFile=${files.knownHostsFile}`,
		"-o",
		"GlobalKnownHostsFile=/dev/null",
		"-o",
		"BatchMode=yes",
		// The "Permanently added" warning would land in the terminal.
		"-o",
		"LogLevel=ERROR",
		"-o",
		"ConnectTimeout=10",
		...extra,
		...(keepAlive
			? ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"]
			: []),
		"-i",
		files.keyFile,
		`${ep.user}@${ep.host}`,
		...(remote === undefined ? [] : [remote]),
	];
}

/**
 * Runs the sessions in neo's own tmux server (`tmux -L neo`) on the host, or on an enrolled machine, through `ssh` with
 * the vault's key. Every remote command string is built by `remoteCommand` (quote.ts).
 */
export function createRealTerminal(
	options: RealTerminalOptions,
): TerminalDriver {
	const { loginUser, identity } = options;
	if (!LOGIN_USER.test(loginUser)) {
		throw new Error(`not a valid login user name: ${loginUser}`);
	}
	const exec = options.exec ?? execFileResult;
	const spawnPty = options.spawnPty ?? spawn;
	const spawnProcess =
		options.spawnProcess ??
		((file: string, args: string[]) =>
			spawnChild(file, args, {
				stdio: ["pipe", "pipe", "pipe"],
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			}));
	let resolver = options.resolver;
	/** Attached ssh programs, each with the promise of its key files being gone. `drain` waits for these. */
	const attached = new Map<IPty, Promise<void>>();

	async function endpointOf(targetId: string | undefined): Promise<Endpoint> {
		if (targetId === undefined || targetId === "host")
			return {
				host: "localhost",
				port: SSH_PORT,
				user: loginUser,
				alias: null,
				tmux: tmuxWords(HOST_TMUX_CONF),
				vm: false,
			};
		if (!resolver) throw new Error(`unknown terminal target: ${targetId}`);
		const at = await resolver.resolve(targetId);
		if (at.pinned) return boxEndpoint(at, at.pinned, targetId);
		return {
			host: at.host,
			port: at.port,
			user: at.user,
			alias: at.hostKeyAlias,
			tmux: tmuxWords(VM_TMUX_CONF),
			vm: true,
			target: targetId,
		};
	}

	/**
	 * A box: everything the resolver says is checked again before a key file is written or ssh runs (the address and the account go
	 * into `ssh -l user -- address`, the host key into known_hosts). The box has the host's tmux settings, not a VM's.
	 */
	function boxEndpoint(
		at: ResolvedTerminalTarget,
		pinned: PinnedSshTarget,
		targetId: string,
	): Endpoint {
		const hostKey = parseHostKey(pinned.hostKey);
		if (
			!BOX_ADDRESS.test(at.host) ||
			!LOGIN_USER.test(at.user) ||
			!Number.isInteger(at.port) ||
			at.port < 1 ||
			at.port > 65535 ||
			!hostKey ||
			pinned.privateKey.trim() === "" ||
			pinned.privateKey.includes("\0")
		)
			throw new NeoError("INVALID", "The box has settings ssh cannot use");
		return {
			host: at.host,
			port: at.port,
			user: at.user,
			alias: null,
			tmux: tmuxWords(HOST_TMUX_CONF),
			vm: false,
			pinned: { privateKey: pinned.privateKey, hostKey: hostKey.key },
			target: targetId,
		};
	}

	/** Boxes take terminal sessions and pasted files only: no script, no transcript, no forward and no command of the file browser. */
	async function machineEndpointOf(
		targetId: string | undefined,
	): Promise<Endpoint> {
		const ep = await endpointOf(targetId);
		if (ep.pinned)
			throw new NeoError(
				"INVALID",
				"That is not available on a box, only its terminal",
			);
		return ep;
	}

	/** The name known_hosts entries use: the alias when there is one. */
	const trustName = (ep: Endpoint) => ep.alias ?? ep.host;
	const openIdentity = (
		ep: Endpoint,
	): Promise<{
		keyFile: string;
		knownHostsFile: string;
		dispose(): Promise<void>;
	}> =>
		ep.pinned
			? // a box has its own key and its own pin: the vault's key and trusted hosts are not involved
				makeSshFiles(
					{
						address: ep.host,
						port: ep.port,
						hostKey: ep.pinned.hostKey,
						privateKey: ep.pinned.privateKey,
					},
					options.pinnedKeyDir,
				)
			: identity.open({ host: trustName(ep), port: ep.port, user: ep.user });

	/** What `ssh` itself failing (exit 255: connection, authentication or the pinned host key) is told as. */
	function sshFailure(ep: Endpoint, stderr: string): Error {
		// A box's key is pinned too, and nothing is ever trusted for the first time here: ssh refuses another key, and it is said so.
		if (ep.pinned && HOST_KEY_CHANGED.test(stderr))
			return new NeoError(
				"CONFLICT",
				"ssh to the box failed: its host key is not the one that was pinned. Remove the box in Settings and add it again if this is expected",
			);
		// A machine's key is pinned: a changed one is refused by ssh itself, and said so (never trusted silently).
		if (ep.vm && HOST_KEY_CHANGED.test(stderr))
			return new NeoError(
				"CONFLICT",
				"ssh to the machine failed: its host key changed. Remove the terminal access and set it up again if this is expected",
			);
		// Exit 255 can also be the remote command's own, so the text may come from the machine: printable ASCII, first line, cut.
		const said = stderr
			.replace(/[^\x20-\x7e\n]/g, "?")
			.trim()
			.split("\n")[0]
			?.slice(0, 200);
		if (ep.pinned)
			return new NeoError("UNAVAILABLE", `ssh to the box failed: ${said}`);
		if (ep.vm)
			return new NeoError("UNAVAILABLE", `ssh to the machine failed: ${said}`);
		return new Error(`ssh to localhost failed: ${said}`);
	}

	function sshFailed(ep: Endpoint, stderr: string): never {
		throw sshFailure(ep, stderr);
	}

	/** One tmux command over ssh without a terminal. Only ssh's own failure throws. */
	const tmux = async (targetId: string | undefined, ...args: string[]) =>
		tmuxAt(await endpointOf(targetId), ...args);

	async function tmuxAt(ep: Endpoint, ...args: string[]): Promise<ExecResult> {
		const remote = remoteCommand(...ep.tmux, ...args);
		const files = await openIdentity(ep);
		try {
			const result = await exec("ssh", sshArgs(ep, files, false, remote));
			if (result.code === SSH_FAILED) sshFailed(ep, result.stderr);
			if (ep.vm && result.code === COMMAND_NOT_FOUND) {
				// Told to the resolver, so the machine's page knows after a restart of neo too.
				if (ep.target !== undefined) resolver?.tmuxMissing?.(ep.target);
				throw new NeoError(
					"CONFLICT",
					"tmux is not installed in the machine; install it from the machine's page (Terminal access) or with its package manager, then open the terminal again",
				);
			}
			return result;
		} finally {
			await files.dispose();
		}
	}

	const tmuxOk = async (targetId: string | undefined, ...args: string[]) => {
		const result = await tmux(targetId, ...args);
		if (result.code !== 0) {
			throw new Error(`tmux ${args[0]} failed: ${result.stderr.trim()}`);
		}
		return result;
	};

	/** Targets whose running tmux server got the live settings since neo started. */
	const settled = new Set<string>();

	/** After a failed try an attach leaves the target alone for this long (it would wait for the ssh timeout each time). */
	const SETTLE_RETRY_MS = 60_000;
	/** An attach waits at most this long for the settings; they finish in the background. */
	const SETTLE_WAIT_MS = 3000;
	const settleRetryAt = new Map<string, number>();

	/**
	 * Best effort: brings the running tmux server of a target up to `TMUX_LIVE_SETTINGS`, and a machine's copy of the
	 * settings file with them. A failure changes nothing for the caller; an attach tries again after a minute.
	 */
	const settling = new Map<string, Promise<void>>();
	function settle(ep: Endpoint): Promise<void> {
		const key = ep.target ?? "host";
		// One run per target at a time: tabs that reconnect together share it.
		const running = settling.get(key);
		if (running) return running;
		const run = (async () => {
			try {
				if (await applySettings(ep)) {
					settled.add(key);
					settleRetryAt.delete(key);
				} else {
					settleRetryAt.set(key, Date.now() + SETTLE_RETRY_MS);
				}
			} finally {
				settling.delete(key);
			}
		})();
		settling.set(key, run);
		return run;
	}

	/**
	 * `settle`, but never for longer than `SETTLE_WAIT_MS`. An attach only does it when it is due; a create always does
	 * (`always`): it may have started a fresh tmux server.
	 */
	async function settleBounded(ep: Endpoint, always = false): Promise<void> {
		const key = ep.target ?? "host";
		if (
			!always &&
			(settled.has(key) || (settleRetryAt.get(key) ?? 0) > Date.now())
		)
			return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			settle(ep),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, SETTLE_WAIT_MS);
			}),
		]);
		clearTimeout(timer);
	}

	/** True when the settings are on the running server (and in a machine's file). */
	async function applySettings(ep: Endpoint): Promise<boolean> {
		try {
			const args = TMUX_LIVE_SETTINGS.flatMap(([name, value], i) => [
				...(i === 0 ? [] : [";"]),
				"set-option",
				"-g",
				name,
				value,
			]);
			const applied = await tmuxAt(ep, ...args);
			if (applied.code !== 0) return false;
			if (ep.vm) {
				const files = await openIdentity(ep);
				try {
					for (const [name, value] of TMUX_LIVE_SETTINGS) {
						await exec(
							"ssh",
							sshArgs(
								ep,
								files,
								false,
								remoteCommand(
									"sh",
									"-c",
									ENSURE_CONF_LINE,
									"neo-conf",
									`set -g ${name} ${value}`,
									VM_TMUX_CONF,
								),
							),
						);
					}
				} finally {
					await files.dispose();
				}
			}
			return true;
		} catch {
			// The session itself works without it; only copies from inside it would not reach the browser.
			return false;
		}
	}

	/** The paste script with no file: `remove` or `sweep`. Throws when the machine cannot be reached or refuses. */
	async function pasteOneShot(
		target: string | undefined,
		mode: "remove" | "sweep",
		name?: string,
	): Promise<void> {
		const ep = await endpointOf(target);
		const files = await openIdentity(ep);
		try {
			const remote = remoteCommand(
				"sh",
				"-c",
				PASTE_SCRIPT,
				...pasteArgs(mode, name),
			);
			const result = await exec("ssh", sshArgs(ep, files, false, remote));
			if (result.code === SSH_FAILED) sshFailed(ep, result.stderr);
			parsePasteAnswer(result.stdout, result.stderr);
		} finally {
			await files.dispose();
		}
	}

	/** The tmux target of a neo session: exactly that name, not a prefix of it. */
	const exact = (id: string) => `=${tmuxName(SessionId.parse(id))}`;

	/** Sessions run as the target's account; a spec cannot ask for another one. */
	async function endpointFor(spec: TerminalSpec): Promise<Endpoint> {
		const ep = await endpointOf(spec.target);
		if (spec.user !== undefined && spec.user !== ep.user) {
			throw new Error(`terminal sessions run as ${ep.user}, not ${spec.user}`);
		}
		return ep;
	}

	function checkSocketPaths(localSocket: string, remoteSocket: string): void {
		for (const path of [localSocket, remoteSocket]) {
			if (!SOCKET_PATH.test(path) || path.length > SOCKET_PATH_MAX)
				throw new Error("not a socket path");
		}
		if (localSocket === remoteSocket) throw new Error("not a socket path");
	}

	/** One `ssh -N` that holds a forward (`-L` or `-R`) open; no command runs on the machine. */
	async function openForward(
		target: string,
		forwardOptions: string[],
	): Promise<Tunnel> {
		const ep = await machineEndpointOf(target);
		const files = await openIdentity(ep);
		let child: ChildProcess;
		try {
			child = spawnProcess(
				"ssh",
				sshArgs(ep, files, false, undefined, [
					"-N",
					"-o",
					"ExitOnForwardFailure=yes",
					"-o",
					"ServerAliveInterval=15",
					"-o",
					"ServerAliveCountMax=3",
					...forwardOptions,
				]),
			);
		} catch (error) {
			await files.dispose();
			throw error;
		}
		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < 8192) stderr += chunk.toString("utf8");
		});
		const listeners: Array<(code: number | null, stderr: string) => void> = [];
		let ended: { code: number | null } | undefined;
		const finish = (code: number | null) => {
			if (ended) return;
			ended = { code };
			// The key files stay until ssh is gone; a failure to delete them has nowhere to go.
			void files
				.dispose()
				.catch(() => {})
				.finally(() => {
					for (const cb of listeners) cb(code, stderr);
				});
		};
		child.once("close", (code) => finish(code));
		child.once("error", () => finish(null));
		return {
			close() {
				if (!ended) child.kill();
			},
			onExit(cb) {
				if (ended) cb(ended.code, stderr);
				else listeners.push(cb);
			},
			stderr: () => stderr,
		};
	}

	return {
		useResolver(next) {
			resolver = next;
		},

		async targets() {
			const host = { id: "host", label: "This host", kind: "host" as const };
			return resolver ? [host, ...(await resolver.targets())] : [host];
		},

		async ensure(spec) {
			const ep = await endpointFor(spec);
			const name = tmuxName(SessionId.parse(spec.id));
			const result = await tmuxAt(
				ep,
				"new-session",
				"-d",
				"-s",
				name,
				...(spec.cwd ? ["-c", spec.cwd] : []),
				...(spec.command ? ["--", spec.command] : []),
			);
			if (result.code !== 0 && !result.stderr.startsWith("duplicate session")) {
				throw new Error(`tmux new-session failed: ${result.stderr.trim()}`);
			}
			await settleBounded(ep, true);
		},

		async list(targetId) {
			const result = await tmux(targetId, "list-sessions", "-F", LIST_FORMAT);
			if (result.code !== 0) {
				if (NO_SERVER.test(result.stderr)) return [];
				throw new Error(`tmux list-sessions failed: ${result.stderr.trim()}`);
			}
			const sessions: RemoteSession[] = [];
			for (const line of result.stdout.split("\n")) {
				const match = LIST_LINE.exec(line);
				if (!match) continue;
				// The VS Code server's own tmux session is not a shell of the owner's.
				if (match[1] === VSCODE.TMUX_SESSION) continue;
				const [
					,
					name = "",
					created = "",
					attached = "",
					command = "",
					cwd = "",
				] = match;
				const bare = name.startsWith("neo-") ? name.slice(4) : "";
				sessions.push({
					id: SessionId.safeParse(bare).success ? bare : null,
					name,
					createdAt: Number(created) * 1000,
					attachedClients: Number(attached),
					paneCommand: command === "" ? null : command,
					cwd,
				});
			}
			return sessions;
		},

		async adopt(name, id, targetId) {
			await tmuxOk(
				targetId,
				"rename-session",
				"-t",
				`=${name}`,
				tmuxName(SessionId.parse(id)),
			);
		},

		async attach(id, attachOptions: AttachOptions): Promise<PtyAttachment> {
			const name = tmuxName(SessionId.parse(id));
			const control = attachOptions.mode === "control";
			const ep = await endpointOf(attachOptions.target);
			// A session that was there before neo was upgraded runs in a server with the old settings.
			await settleBounded(ep);
			const remote = remoteCommand(
				...ep.tmux,
				// Never `new-session -A`: a session that vanished must not come back as a new, empty shell under the old id.
				"attach-session",
				...(control ? [] : ["-r"]),
				"-t",
				`=${name}`,
			);
			const files = await openIdentity(ep);
			let pty: IPty;
			try {
				pty = spawnPty("ssh", sshArgs(ep, files, true, remote), {
					name: "xterm-256color",
					cols: attachOptions.cols,
					rows: attachOptions.rows,
					env: {
						PATH: process.env.PATH ?? "/usr/bin:/bin",
						TERM: "xterm-256color",
					},
					encoding: null,
				});
			} catch (error) {
				await files.dispose();
				throw error;
			}

			let onData: ((chunk: Uint8Array) => void) | undefined;
			let onExit: ((code: number | null) => void) | undefined;
			let disposed: () => void = () => {};
			attached.set(
				pty,
				new Promise<void>((resolve) => {
					disposed = resolve;
				}),
			);
			// Output that arrives before the caller has registered is held back, not lost.
			const early: Uint8Array[] = [];
			let exited: { code: number | null } | undefined;
			pty.onData((data) => {
				const chunk = chunkOf(data);
				if (onData) onData(chunk);
				else early.push(chunk);
			});
			pty.onExit(({ exitCode, signal }) => {
				exited = { code: signal ? null : exitCode };
				// A failure here has nowhere to go: the attachment is over either way.
				void files
					.dispose()
					.catch(() => {})
					.finally(() => {
						attached.delete(pty);
						disposed();
					});
				onExit?.(exited.code);
			});

			return {
				pause: () => pty.pause(),
				resume: () => pty.resume(),
				onData(cb) {
					onData = cb;
					for (const chunk of early.splice(0)) cb(chunk);
				},
				onExit(cb) {
					onExit = cb;
					if (exited) cb(exited.code);
				},
				write(data) {
					if (control) writePty(pty, data);
				},
				resize(cols, rows) {
					if (control) pty.resize(cols, rows);
				},
				close() {
					pty.kill();
				},
			};
		},

		async storePaste({ target, name, size, stream, signal }) {
			// The same ssh account and key as the session itself: the file lands on the machine the session runs on, as its user.
			const ep = await endpointOf(target);
			const files = await openIdentity(ep);
			try {
				const remote = remoteCommand(
					"sh",
					"-c",
					PASTE_SCRIPT,
					...pasteArgs("store", name, size),
				);
				const child = spawnProcess("ssh", sshArgs(ep, files, false, remote));
				return await driveScript(child, {
					stream,
					signal,
					onExit: (code, stderr) => {
						if (code === SSH_FAILED) sshFailed(ep, stderr);
					},
				});
			} finally {
				await files.dispose();
			}
		},

		async runScript(run) {
			const ep = await machineEndpointOf(run.target);
			const files = await openIdentity(ep);
			try {
				const remote = remoteCommand(
					"sh",
					"-c",
					run.script,
					"neo-script",
					...(run.args ?? []),
				);
				const child = spawnProcess("ssh", sshArgs(ep, files, false, remote));
				return await collectScript(child, {
					stdin: run.stdin,
					timeoutMs: run.timeoutMs,
					signal: run.signal,
					onLine: run.onLine,
					onExit: (code, stderr) => {
						if (code === SSH_FAILED) sshFailed(ep, stderr);
					},
				});
			} finally {
				await files.dispose();
			}
		},

		async readClaudeTranscript(read) {
			checkClaudeRead(read);
			const ep = await machineEndpointOf(read.target);
			const files = await openIdentity(ep);
			try {
				const remote = remoteCommand(
					"sh",
					"-c",
					CLAUDE_READ_SCRIPT,
					"neo-script",
					...claudeReadArgs(read),
				);
				const child = spawnProcess("ssh", sshArgs(ep, files, false, remote));
				const result = await collectBytes(child, {
					maxBytes: read.maxBytes,
					timeoutMs: read.timeoutMs ?? CLAUDE_READ_TIMEOUT_MS,
					signal: read.signal,
					onExit: (code, stderr) => {
						if (code === SSH_FAILED) sshFailed(ep, stderr);
					},
				});
				return parseClaudeRead(result.code, result.stdout);
			} finally {
				await files.dispose();
			}
		},

		async openTunnel({ target, localSocket, remoteSocket }) {
			// Both paths go into one ssh option (`-L local:remote`): plain absolute paths, nothing that ssh could split or expand.
			checkSocketPaths(localSocket, remoteSocket);
			return openForward(target, [
				// Replace a socket left behind by a forward that was killed; the file is made 0660 (owner and group:
				// the group of the directory it lies in is the one that may open it, nobody else).
				"-o",
				"StreamLocalBindUnlink=yes",
				"-o",
				"StreamLocalBindMask=0117",
				"-L",
				`${localSocket}:${remoteSocket}`,
			]);
		},

		// The machine's sshd makes `remoteSocket` as the login user (mode 0600 under its default StreamLocalBindMask). The
		// StreamLocalBind options are the client's own and do not apply to a socket the server binds. A stale socket on the
		// machine blocks the forward (ExitOnForwardFailure ends ssh): the caller removes it before it opens the next one.
		async openReverseTunnel({ target, remoteSocket, localSocket }) {
			checkSocketPaths(localSocket, remoteSocket);
			return openForward(target, ["-R", `${remoteSocket}:${localSocket}`]);
		},

		async paneCwd(id, target) {
			const result = await tmux(
				target,
				"display-message",
				"-p",
				"-t",
				`${exact(id)}:`,
				"#{pane_current_path}",
			);
			const path = result.stdout.split("\n")[0]?.trim() ?? "";
			return result.code === 0 && path.startsWith("/") ? path : null;
		},

		async spawnRemote({ target, command }) {
			if (target === "host") {
				throw new NeoError(
					"INVALID",
					"A command runs on a machine, not the host",
				);
			}
			const ep = await machineEndpointOf(target);
			const files = await openIdentity(ep);
			let child: ChildProcess;
			try {
				child = spawnProcess(
					"ssh",
					sshArgs(ep, files, false, remoteCommand(...command), [], true),
				);
			} catch (error) {
				await files.dispose();
				throw error;
			}
			let stderr = "";
			child.stderr?.on("data", (chunk: Buffer) => {
				if (stderr.length < REMOTE_STDERR_BYTES) {
					stderr += chunk.toString("utf8", 0, REMOTE_STDERR_BYTES);
				}
			});
			// Nobody reads the pipes after an early failure; their errors (EPIPE) are not the caller's.
			child.stdin?.on("error", () => {});
			child.stdout?.on("error", () => {});
			const exited = new Promise<RemoteExit>((resolve) => {
				child.once("error", (error) =>
					resolve({
						code: null,
						stderr,
						failure: new NeoError(
							"UNAVAILABLE",
							`Could not start ssh: ${error.message}`,
						),
					}),
				);
				child.once("close", (code) =>
					resolve({
						code,
						stderr,
						failure: code === SSH_FAILED ? sshFailure(ep, stderr) : undefined,
					}),
				);
			}).then(async (result) => {
				// A key file that cannot be removed is not the caller's problem here: `exited` never rejects.
				await files.dispose().catch(() => {});
				return result;
			});
			return {
				stdin: child.stdin as Writable,
				stdout: child.stdout as Readable,
				exited,
				kill: () => {
					child.stdin?.destroy();
					child.kill();
				},
			};
		},

		async removePaste(target, name) {
			await pasteOneShot(target, "remove", name);
		},

		async sweepPaste(target) {
			await pasteOneShot(target, "sweep");
		},

		async drain() {
			for (const pty of attached.keys()) pty.kill();
			// A program that does not die must not hold the shutdown.
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				Promise.all(attached.values()),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
				}),
			]);
			clearTimeout(timer);
		},

		async kill(id, targetId) {
			const result = await tmux(targetId, "kill-session", "-t", exact(id));
			if (
				result.code !== 0 &&
				!/can't find session/.test(result.stderr) &&
				!NO_SERVER.test(result.stderr)
			) {
				throw new Error(`tmux kill-session failed: ${result.stderr.trim()}`);
			}
		},

		async capture(id, lines, targetId) {
			if (!Number.isInteger(lines) || lines < 1) {
				throw new Error("lines must be a positive integer");
			}
			const result = await tmuxOk(
				targetId,
				"capture-pane",
				"-p",
				"-e",
				"-S",
				`-${lines}`,
				"-t",
				`${exact(id)}:`,
			);
			// The pane is padded with empty lines up to its height.
			return result.stdout.replace(/\n+$/, "\n");
		},
	};
}
