import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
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
import { createInProcessShells } from "../in-process-shells.js";
import { LIST_REPO_SCRIPT, splitRepoLines } from "../list-repo.js";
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
	RemoteProcess,
	RemoteSession,
	ResolvedServer,
	ResolvedTerminalTarget,
	TerminalDriver,
	TerminalSpec,
	TerminalTargetResolver,
} from "../ports.js";
import { chunkOf, writePty } from "../pty.js";
import { remoteCommand, shellQuote } from "../quote.js";
import { type LoginWaiter, loginGates } from "../remote/login-gate.js";
import { endSsh, runSsh } from "../remote/run-ssh.js";
import {
	awaitsLogin,
	callAsLoginCheck,
	checkServerHop,
	execServerSsh,
	guardedEndpoint,
	makeServerSshFiles,
	NOT_SHOWN,
	noteSshEnded,
	passServerLogin,
	type ServerExecResult,
	type ServerSshDeps,
	type ServerSshFiles,
	type ServerSshOptions,
	serverFailureText,
	serverMasterArgs,
	serverSshArgs,
	sshFailureOf,
} from "../remote/server-ssh.js";
import {
	createSharedSsh,
	followerArgs,
	forwardArgs,
	SHARED_MASTER_SCRIPT,
	SHARED_READY,
	type SharedLine,
	type SharedMaster,
} from "../remote/shared-ssh.js";
import { makeSshFiles, parseHostKey, sshOptions } from "../remote/ssh.js";
import { RemoteError } from "../remote/types.js";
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
const DRAIN_TIMEOUT_MS = 3000;
/** The master of a shared connection listens within this long, counted from a saved password's login. */
const MASTER_LIMIT_MS = 30_000;
/** How long after its ssh has exited a pipe may stay open (the ssh of a jump host under it holds them much longer). */
const PIPE_GRACE_MS = 500;
/** The same for a follower, whose pipes the master writes: everything is read long before this. */
const FOLLOWER_GRACE_MS = 5000;
/** A forward is asked of the master, which is on this machine. */
const FORWARD_TIMEOUT_MS = 15_000;
/** What a follower says when sshd's `MaxSessions` leaves no channel. */
const NO_SESSION_LEFT = /Session open refused by peer/;
/** `ssh` itself failed (connection or authentication), as opposed to the remote command. */
const SSH_FAILED = 255;
/** What `ssh` itself prints when the server has no such subsystem. */
const NO_SUBSYSTEM = /^subsystem request failed on channel \d+/m;
const HOST_KEY_CHANGED =
	/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .+ has changed|Host key verification failed/;
/**
 * What a shell says when a command does not exist, and also when one is there but cannot be loaded (a swapping computer). So tmux
 * counts as missing only when the shell there then looks for it (`LOOK_FOR_TMUX`) and answers with neod's own word.
 */
const COMMAND_NOT_FOUND = 127;
const LOOK_FOR_TMUX =
	"command -v tmux >/dev/null 2>&1 && echo neo-tmux:there || echo neo-tmux:missing";

export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** What a look for repositories brought with a listing (`list-repo.ts`). */
type RepoListing = Pick<ReturnType<typeof splitRepoLines>, "repos" | "done">;

export interface RealTerminalOptions {
	/** `NEO_LOGIN_USER`: the account neo logs in as over ssh to localhost. */
	loginUser: string;
	identity: HostSshIdentity;
	/** Turns a machine name into an address (2b.6). The app can also hand it over later with `useResolver`. */
	resolver?: TerminalTargetResolver;
	/** How long each hop of a sign-in with a saved password may take (default 30 s); a seam for tests. */
	loginLimitMs?: number;
	/** Runs a command without a terminal. Defaults to `runSsh`; a seam for tests. */
	exec?: ServerSshDeps["exec"];
	/** Starts a command under a pseudo-terminal. Defaults to node-pty; a seam for tests. */
	spawnPty?: typeof spawn;
	/** Starts a command with pipes (the paste upload feeds its standard input). Defaults to `child_process.spawn`; a seam for tests. */
	spawnProcess?: (
		file: string,
		args: string[],
		/** ssh's whole environment, given with a saved password only. */
		env?: Record<string, string>,
	) => ChildProcess;
	/** The parent of a process, for the askpass of a saved password (default: `/proc/<pid>/stat`); a seam for tests. */
	parentOf?: ServerSshOptions["parentOf"];
	/** The login gates of the saved passwords (default: those of this process); a seam for tests. */
	gates?: ServerSshOptions["gates"];
	/** Where the key files of a box's terminal are made (a private folder inside); `RUNTIME_DIRECTORY`, else the temp folder. */
	pinnedKeyDir?: string;
	/**
	 * The tmux settings a saved server gets once, in `~/.config/neo/tmux.conf` there (a machine gets them when it is enrolled). Defaults
	 * to the host's own file (`HOST_TMUX_CONF`); null: none is written and tmux starts with its defaults.
	 */
	tmuxConf?: () => Promise<string | null>;
}

/** A saved server's target id (`srv-` and 8 hex digits). Its sessions may live in this process, which a machine's cannot. */
const SERVER_TARGET = /^srv-[0-9a-f]{8}$/;
const NOT_ON_SERVERS = "Not available on saved servers";
/** A session kept in neod waits this long for its first output (a slow login), then this long for ssh's own failure to show. */
const CONNECT_WAIT_MS = 15_000;
const EXIT_GRACE_MS = 300;

/** tmux is not on the server: a create falls back to a session kept in neod. */
class TmuxMissingError extends NeoError {
	constructor(message: string) {
		super("CONFLICT", message);
	}
}

/**
 * Whether a call failed because a saved server has no tmux: the server itself answers, only what was in tmux there cannot be
 * asked about.
 */
export const isTmuxMissing = (error: unknown): boolean =>
	error instanceof TmuxMissingError;

/** What is left of ssh's own output when it fails before the shell starts (a server's text is data: printable, cut). */
const failureLines = (text: string): string =>
	text
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC starts the sequence
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replaceAll("\r", "")
		.slice(-4096);

/** Writes the tmux settings of a saved server unless they are there (once per server and run of neod). */
const WRITE_CONF_SCRIPT =
	'mkdir -p "$HOME/.config/neo" && { [ -f "$HOME/$1" ] || printf \'%s\' "$2" > "$HOME/$1"; }';

/**
 * The call that may start tmux's server on a saved server: `sh -c <script> neo-tmux <settings file> <tmux arguments>`. The file is
 * named only when it is there (neod's write of it is best effort, and the owner may delete it): tmux takes a `-f` file that is
 * missing for an error and shows it on the first attach, in a view that takes what the owner types instead of the shell.
 */
const SERVER_TMUX_START =
	'f="$1"; shift; [ -r "$f" ] || f=/dev/null; exec tmux -u -L neo -f "$f" "$@"';

/** A saved server's connection: its generated config, or the vault's/box's three files. */
type SshFiles =
	| { keyFile: string; knownHostsFile: string; dispose(): Promise<void> }
	| ServerSshFiles;
const isServerFiles = (files: SshFiles): files is ServerSshFiles =>
	"configFile" in files;

// name:created:attached:command:path. tmux has already replaced ':' and '.' in the name, and a name never has
// control characters; the path is last and absolute.
const LIST_FORMAT =
	"#{session_name}:#{session_created}:#{session_attached}:#{pane_current_command}:#{pane_current_path}";
const LIST_LINE = /^([^:]+):(\d+):(\d+):(.*?):((?:\/.*)?)$/;

// tmux's two ways of saying that no server runs (`client.c`): the socket refuses, or it is not there. It prints "error connecting to"
// for every other error too (no memory, busy, no permission), and none of those says anything about the sessions.
const NO_SERVER =
	/no server running|error connecting to .* \(No such file or directory\)/;
// What tmux answers about one session that is not there; "no current target": the server has no session at all; "session not
// found": tmux before 2.x.
const NO_SESSION = /can't find session|session not found|no current target/;

// What one answer of `list-sessions` may hold.
const LIST_MAX_BYTES = 1024 * 1024;
/** The repository lines that come with it (200 of them, a folder name each). */
const LIST_REPO_BYTES = 64 * 1024;
/**
 * A target whose look for repositories did not finish is listed without one for this long, and twice as long after each
 * further one that does not, up to the longest: a look at a dead mount stays on the target until the mount returns.
 */
const REPO_RETRY_MS = 10 * 60_000;
const REPO_RETRY_MAX_MS = 24 * 60 * 60_000;
const LIST_MAX_SESSIONS = 200;
const LIST_NAME_MAX = 200;
const LIST_COMMAND_MAX = 128;
const LIST_CWD_MAX = 4096;
// control characters, line separators and the ones that turn the direction of text
const UNSHOWN = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu;
const shownText = (text: string, max: number): string =>
	text.replace(UNSHOWN, "").slice(0, max);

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
	/** The terminal target id of a machine, box or saved server (what the resolver knows it by). */
	target?: string;
	/** A saved server: its own generated ssh config (`remote/server-ssh.ts`); nothing of `pinned` or the vault is involved. */
	server?: ResolvedServer;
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
 * For an attached terminal only, in front of everything else ssh is told (the first value given wins): a line that is gone is
 * noticed after 15 to 20 seconds, not 60. A line cut too early costs little, as the session is tmux's and the tab attaches
 * again. Transfers, forwards and the shells neod keeps (which end with their ssh) keep their longer limits.
 */
const ATTACH_ALIVE = [
	"-o",
	"ServerAliveInterval=5",
	"-o",
	"ServerAliveCountMax=3",
];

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
	const exec = options.exec ?? runSsh;
	const spawnPty = options.spawnPty ?? spawn;
	const spawnProcess =
		options.spawnProcess ??
		((file: string, args: string[], env?: Record<string, string>) =>
			spawnChild(file, args, {
				stdio: ["pipe", "pipe", "pipe"],
				env: env ?? { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			}));
	let resolver = options.resolver;
	/** Attached ssh programs, each with the promise of its key files being gone. `drain` waits for these. */
	const attached = new Map<IPty, Promise<void>>();
	/** `drain` ran: nothing new is started on a saved server. */
	let stopping = false;
	/** Sessions of saved servers that are kept in this process (no tmux there), and the key files they hold until they end. */
	const shells = createInProcessShells();
	const shellFiles = new Set<Promise<void>>();
	/** Servers whose tmux settings file was looked after since neod started. */
	const confWritten = new Set<string>();
	/** What the owner calls a saved server, as last resolved (for what a call is told while its connection is down). */
	const serverNames = new Map<string, string>();
	const nameFor = (target: string) => serverNames.get(target) ?? "The server";
	const serverAway = (target: string) =>
		new NeoError("UNAVAILABLE", `${nameFor(target)} does not answer`);
	/** The shared connections of saved servers: what is held, used or forwarded through goes over one ssh for each. */
	const shared = createSharedSsh({
		start: (target, socket, stop) => startMaster(target, socket, stop),
		away: serverAway,
		baseDir: options.pinnedKeyDir,
	});
	/** The forwards to saved servers, by target and local socket: an old one is cancelled before the next is asked for. */
	const sharedForwards = new Map<string, () => Promise<void>>();
	const forwardTurns = new Map<string, Promise<void>>();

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
		if (at.server) return serverEndpoint(at.server, targetId);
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

	/**
	 * A saved server: the whole endpoint is checked again before a key file is written or ssh runs (`checkServerHop`: the address and
	 * the account go into the generated config, the host key into known_hosts). It has the tmux settings file of a machine.
	 */
	function serverEndpoint(server: ResolvedServer, targetId: string): Endpoint {
		const checked = checkServerHop(server.endpoint);
		const jump = server.endpoint.jump
			? checkServerHop(server.endpoint.jump)
			: undefined;
		serverNames.set(targetId, server.label ?? checked.address);
		return {
			host: checked.address,
			port: checked.port,
			user: checked.user,
			alias: null,
			tmux: tmuxWords(VM_TMUX_CONF),
			vm: false,
			target: targetId,
			server: {
				...server,
				endpoint: { ...checked, ...(jump ? { jump } : {}) },
			},
		};
	}

	/**
	 * Boxes take terminal sessions and pasted files only: no script, no transcript, no forward and no command of the file browser.
	 * Saved servers take sessions, pasted files and sftp, and a script, a transcript read or a forward only for a caller that
	 * says `savedServer`: whatever else works on machines must not reach one.
	 */
	async function machineEndpointOf(
		targetId: string | undefined,
		savedServer?: true,
	): Promise<Endpoint> {
		const ep = await endpointOf(targetId);
		if (ep.server) {
			if (savedServer !== true || ep.target === undefined)
				throw new NeoError("UNAVAILABLE", NOT_ON_SERVERS);
			return ep;
		}
		if (ep.pinned)
			throw new NeoError(
				"INVALID",
				"That is not available on a box, only its terminal",
			);
		return ep;
	}

	/** The name known_hosts entries use: the alias when there is one. */
	const trustName = (ep: Endpoint) => ep.alias ?? ep.host;
	/** `waiter`: whoever a saved server's sign-in is for, when it can go away or wants to know that it waits. */
	const openIdentity = (
		ep: Endpoint,
		waiter?: LoginWaiter,
	): Promise<SshFiles> =>
		ep.server
			? // a saved server has its own key, pin and (maybe) jump host in one generated config
				openServer(ep.server, waiter)
			: ep.pinned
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

	/** `sshArgs` for the files `openIdentity` made: a saved server's call is its generated config and nothing else on the command line. */
	function sshArgsFor(
		ep: Endpoint,
		files: SshFiles,
		tty: boolean,
		remote: string | undefined,
		extra: string[] = [],
		keepAlive = false,
	): string[] {
		if (ep.server) {
			// no forward, no `-N`: a saved server's connection carries a shell, the paste script and the sftp subsystem only
			if (!isServerFiles(files) || extra.length > 0)
				throw new NeoError("UNAVAILABLE", NOT_ON_SERVERS);
			if (tty) return serverSshArgs(files, { tty: true, remote });
			if (remote === undefined)
				throw new NeoError("UNAVAILABLE", NOT_ON_SERVERS);
			return serverSshArgs(files, { tty: false, remote });
		}
		if (isServerFiles(files))
			throw new Error("the files of a saved server are for a saved server");
		return sshArgs(ep, files, tty, remote, extra, keepAlive);
	}

	/** What `ssh` itself failing (exit 255: connection, authentication or the pinned host key) is told as; not for saved servers. */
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

	const hopsOf = ({ endpoint }: ResolvedServer) => ({
		dest: endpoint,
		...(endpoint.jump ? { jump: endpoint.jump } : {}),
	});

	/** What the owner calls a saved server. */
	const nameOf = (server: ResolvedServer) =>
		server.label ?? server.endpoint.address;

	/** A failure of a saved server in the owner's words; anything else as it is. */
	function inWords(server: ResolvedServer, error: unknown): unknown {
		if (!(error instanceof RemoteError)) return error;
		const { endpoint, jumpLabel } = server;
		return serverFailureText(error, {
			name: nameOf(server),
			address: endpoint.address,
			port: endpoint.port,
			user: endpoint.user,
			jumpName: jumpLabel ?? endpoint.jump?.address,
			jumpUser: endpoint.jump?.user,
		});
	}

	/** What a call to a saved server needs of the driver for its saved passwords. */
	const signInOf = (server: ResolvedServer) => ({
		exec,
		baseDir: options.pinnedKeyDir,
		parentOf: options.parentOf,
		gates: options.gates,
		loginLimitMs: options.loginLimitMs,
		report: server.report,
	});

	/** The files of one ssh to a saved server. With a saved password, only after a login with it has worked (D5b). */
	const loggedIn = (
		server: ResolvedServer,
		waiter?: LoginWaiter,
	): Promise<void> =>
		passServerLogin(server.endpoint, {
			...signInOf(server),
			...waiter,
		}).catch((error) => {
			throw inWords(server, error);
		});

	async function openServer(
		server: ResolvedServer,
		waiter?: LoginWaiter,
	): Promise<ServerSshFiles> {
		// waits while another sign-in proves the same saved password, and is not made when that one was refused
		await loggedIn(server, waiter);
		const files = await makeServerSshFiles(
			guardedEndpoint(server.endpoint, options.gates),
			options.pinnedKeyDir,
			{
				parentOf: options.parentOf,
				gates: options.gates,
				loginLimitMs: options.loginLimitMs,
			},
		).catch((error) => {
			throw inWords(server, error);
		});
		// nothing is started while neod is stopping, or for whoever went away meanwhile
		if (stopping || waiter?.signal?.aborted) {
			await files.dispose();
			waiter?.signal?.throwIfAborted();
			throw new NeoError("UNAVAILABLE", "neod is stopping");
		}
		return files;
	}

	/**
	 * What an ssh of these files that has ended (`code` null: it was ended) is told as; undefined when ssh itself got through. With
	 * a saved password, what its askpass channel refused counts whatever the status says.
	 */
	function failureOf(
		ep: Endpoint,
		files: SshFiles,
		code: number | null,
		stderr: string,
		/** ssh was stopped before anything came back from the far side. */
		stopped: boolean,
	): Error | undefined {
		if (!ep.server || !isServerFiles(files))
			return code === SSH_FAILED ? sshFailure(ep, stderr) : undefined;
		const hops = hopsOf(ep.server);
		const noted = noteSshEnded(hops, signInOf(ep.server), files, {
			code,
			stderr,
			stopped,
		});
		const failure = noted ?? sshFailureOf(hops, files, { code, stderr });
		return failure && (inWords(ep.server, failure) as Error);
	}

	/** An ssh that neod's time limit stopped before the far side had said anything. */
	const silent = (result: ExecResult): boolean =>
		result.code === -1 && result.stdout === "";

	/** `text` as neod may show or keep it: without a saved password that a server sent back. */
	const scrubbed = (files: SshFiles, text: string): string =>
		(isServerFiles(files) ? files.askpass?.scrub(text) : undefined) ?? text;

	/** A server that may have a password of this connection can send it back in any shape: no message takes its words. */
	const hidden = (files: SshFiles): boolean =>
		isServerFiles(files) && files.askpass !== undefined;
	const told = (files: SshFiles) => (words: string) =>
		hidden(files) ? NOT_SHOWN : words;

	/** One ssh that runs to its end: with a saved password, in its environment and known to its channel. */
	const execOn = (
		files: SshFiles,
		args: string[],
		maxBytes?: number,
	): Promise<ExecResult> => {
		const limit = maxBytes === undefined ? {} : { maxBytes };
		if (isServerFiles(files))
			return execServerSsh(files, args, { exec }, limit);
		return maxBytes === undefined
			? exec("ssh", args)
			: exec("ssh", args, limit);
	};

	/** Throws when ssh itself did not get through. `stdout` and `said` (what a message may tell of a failed command) are safe to use. */
	function ended(
		ep: Endpoint,
		files: SshFiles,
		result: ExecResult,
	): ExecResult & { said: string } {
		const failure = failureOf(
			ep,
			files,
			result.code,
			result.stderr,
			silent(result),
		);
		if (failure) throw failure;
		// only a call with a saved password comes back when it was ended
		if (ep.server && result.code === -1)
			throw new NeoError(
				"UNAVAILABLE",
				`${nameOf(ep.server)} did not answer in time`,
			);
		return {
			...result,
			stdout: scrubbed(files, result.stdout),
			said: hidden(files) ? `exit code ${result.code}` : result.stderr,
		};
	}

	/** An ssh with pipes: with a saved password, in its environment, known to its channel and ended by it. */
	function startProcess(files: SshFiles, args: string[]): ChildProcess {
		const askpass = isServerFiles(files) ? files.askpass : undefined;
		if (!askpass) return spawnProcess("ssh", args);
		const child = spawnProcess("ssh", args, { ...askpass.env });
		askpass.started(child.pid, () => endSsh(child));
		return child;
	}

	/** The same under a pseudo-terminal. */
	function startPty(
		ep: Endpoint,
		files: SshFiles,
		args: string[],
		size: { cols: number; rows: number },
	): IPty {
		const askpass = isServerFiles(files) ? files.askpass : undefined;
		const pty = spawnPty("ssh", args, {
			name: "xterm-256color",
			...size,
			env: askpass
				? { ...askpass.env }
				: { PATH: process.env.PATH ?? "/usr/bin:/bin", TERM: "xterm-256color" },
			encoding: null,
		});
		if (askpass) {
			let over = false;
			// what ssh itself says comes first; what follows is the session's own output
			let head = "";
			pty.onData((data) => {
				if (head.length < 2048)
					head += Buffer.from(chunkOf(data)).toString("utf8");
			});
			pty.onExit(({ exitCode, signal }) => {
				over = true;
				// a refusal or a dropped connection counts for the gates, whenever the session ends
				if (ep.server && isServerFiles(files))
					noteSshEnded(hopsOf(ep.server), signInOf(ep.server), files, {
						code: signal ? null : exitCode,
						stderr: failureLines(head),
						stopped: Boolean(signal) && head === "",
					});
			});
			// after the exit the process id may be another's
			askpass.started(pty.pid, () => {
				if (!over) pty.kill("SIGKILL");
			});
		}
		return pty;
	}

	/**
	 * Ends the ssh of a terminal nobody looks at any more. One that was given a saved password and has not logged in yet runs on
	 * until its mark is there, or to the sign-in limit: ended now, a good password would count as refused (D5b).
	 */
	function release(ep: Endpoint, files: SshFiles, pty: IPty): void {
		const signedIn =
			ep.server && isServerFiles(files) && awaitsLogin(hopsOf(ep.server), files)
				? files.askpass?.signedIn
				: undefined;
		if (!signedIn) {
			pty.kill();
			return;
		}
		// a paused terminal would hold its ssh back
		pty.resume();
		void signedIn.then(() => pty.kill());
	}

	// ---- the shared connection of a saved server (`remote/shared-ssh.ts`) ------------------------------------------------

	/** A pipe that outlives its ssh is let go of, so that whoever waits for the end of the process is told. */
	function closeAfterExit(child: ChildProcess, graceMs: number): void {
		child.once("exit", () => {
			const timer = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
			}, graceMs);
			timer.unref?.();
			child.once("close", () => clearTimeout(timer));
		});
	}

	/**
	 * Waits for the master to say that it listens (`result` as of a login check: what it printed, or how it ended). `ended` is
	 * the end of its ssh, whenever that comes; `said` is what ssh printed until then.
	 */
	function untilListening(
		child: ChildProcess,
		signedIn: Promise<void> | undefined,
		stop: AbortSignal,
	) {
		let stdout = "";
		let stderr = "";
		closeAfterExit(child, PIPE_GRACE_MS);
		const ended = new Promise<number | null>((resolve) => {
			child.once("close", (code) => resolve(code));
			child.once("error", () => resolve(null));
		});
		let listening = false;
		const result = new Promise<ServerExecResult>((resolve) => {
			child.stdout?.on("data", (chunk: Buffer) => {
				if (listening) return;
				stdout = (stdout + chunk.toString("utf8")).slice(-4096);
				if (!stdout.includes(`${SHARED_READY}\n`)) return;
				listening = true;
				resolve({ code: 0, stdout, stderr: "" });
			});
			void ended.then((code) =>
				resolve({ code: code ?? -1, stdout, stderr: stderr }),
			);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < REMOTE_STDERR_BYTES) stderr += chunk.toString("utf8");
		});
		// never written to and never ended: the master's own command lives as long as neod holds this end
		child.stdin?.on("error", () => {});
		child.stdout?.on("error", () => {});
		let over = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const limit = () => {
			if (over) return;
			timer = setTimeout(() => child.kill(), MASTER_LIMIT_MS);
			timer.unref?.();
		};
		// with a saved password the sign-in has a limit of its own (the askpass channel ends ssh): this one counts after it
		if (signedIn) void signedIn.then(limit);
		else limit();
		const abort = () => child.kill();
		stop.addEventListener("abort", abort, { once: true });
		void result.then(() => {
			over = true;
			clearTimeout(timer);
		});
		void ended.then(() => stop.removeEventListener("abort", abort));
		return { result, ended, said: () => stderr };
	}

	/**
	 * Signs in to a saved server and leaves ssh listening on `socket`. This is a sign-in like any other: nothing is started for a
	 * refused password, and with a saved password whose gate is closed this very ssh is the login check, so that one is tried.
	 */
	async function startMaster(
		target: string,
		socket: string,
		stop: AbortSignal,
	): Promise<SharedMaster> {
		const ep = await endpointOf(target);
		const server = ep.server;
		if (!server)
			throw new NeoError("INVALID", "Only a saved server takes this");
		const hops = hopsOf(server);
		const gone = () => new NeoError("UNAVAILABLE", "neod is stopping");
		let running:
			| (ReturnType<typeof untilListening> & {
					child: ChildProcess;
					files: ServerSshFiles;
			  })
			| undefined;
		const call = async () => {
			const files = await makeServerSshFiles(
				guardedEndpoint(server.endpoint, options.gates),
				options.pinnedKeyDir,
				{
					parentOf: options.parentOf,
					gates: options.gates,
					loginLimitMs: options.loginLimitMs,
				},
			).catch((error) => {
				throw inWords(server, error);
			});
			let child: ChildProcess;
			try {
				if (stopping || stop.aborted) throw gone();
				child = startProcess(
					files,
					serverMasterArgs(
						files,
						socket,
						remoteCommand("sh", "-c", SHARED_MASTER_SCRIPT),
					),
				);
			} catch (error) {
				await files.dispose();
				throw error;
			}
			running = {
				child,
				files,
				...untilListening(child, files.askpass?.signedIn, stop),
			};
			return { files, result: await running.result };
		};
		/** Ends what was started and takes its files away. */
		const discard = async () => {
			if (!running) return;
			running.child.kill();
			await running.ended;
			await running.files.dispose().catch(() => {});
		};
		try {
			const { result } = await callAsLoginCheck(
				hops,
				signInOf(server),
				call,
				(stdout) => stdout.includes(SHARED_READY),
			);
			if (result.code !== 0 || !result.stdout.includes(SHARED_READY)) {
				const stopped = result.code === -1 && result.stdout === "";
				const failure =
					running &&
					failureOf(
						ep,
						running.files,
						result.code === -1 ? null : result.code,
						result.stderr,
						stopped,
					);
				if (failure) throw failure;
				throw new NeoError(
					"UNAVAILABLE",
					result.code === -1
						? `${nameOf(server)} did not answer in time`
						: `${nameOf(server)} did not open a connection neod can use (exit code ${result.code})`,
				);
			}
		} catch (error) {
			await discard();
			throw inWords(server, error);
		}
		const master = running as NonNullable<typeof running>;
		return {
			ended: master.ended.then(async (code) => {
				// a connection that dropped closes the gates, so that the next sign-in is checked first
				noteSshEnded(hops, signInOf(server), master.files, {
					code,
					stderr: master.said(),
				});
				await master.files.dispose().catch(() => {});
			}),
			kill: () => void master.child.kill(),
			scrub: (text) => scrubbed(master.files, text),
		};
	}

	/** One follower: a command over the shared connection. */
	function follow(line: SharedLine, words: string[]): ChildProcess {
		const child = spawnProcess(
			"ssh",
			followerArgs(line.configFile, remoteCommand(...words)),
		);
		closeAfterExit(child, FOLLOWER_GRACE_MS);
		return child;
	}

	/** What a follower's exit 255 is: the connection is not there, or sshd had no channel left. Its words are never repeated. */
	const followerFailure = (target: string, stderr: string): NeoError =>
		NO_SESSION_LEFT.test(stderr)
			? new NeoError(
					"UNAVAILABLE",
					`${nameFor(target)} has no session left on the shared connection: its sshd allows too few at once (MaxSessions in its sshd_config), or scripts that hang there still hold them`,
				)
			: serverAway(target);

	/** A command of a caller that said `savedServer`, over the shared connection. */
	async function onShared<T>(
		target: string,
		signal: AbortSignal | undefined,
		words: string[],
		collect: (child: ChildProcess, line: SharedLine) => Promise<T>,
	): Promise<T> {
		const line = await shared.channel(target, signal);
		try {
			return await collect(follow(line, words), line);
		} finally {
			line.release();
		}
	}

	/**
	 * One change of a forward after the other: an opening, or the end of one. So a cancel that comes late finds its own
	 * forward over already and never meets a newer one on the same local socket.
	 */
	function inForwardTurn<T>(key: string, change: () => Promise<T>): Promise<T> {
		const run = (forwardTurns.get(key) ?? Promise.resolve()).then(change);
		const done = run.then(
			() => {},
			() => {},
		);
		forwardTurns.set(key, done);
		void done.then(() => {
			if (forwardTurns.get(key) === done) forwardTurns.delete(key);
		});
		return run;
	}

	/** `ssh -L` over the shared connection: asked of the master, and cancelled there when the tunnel is closed. */
	function openSharedForward(
		target: string,
		localSocket: string,
		remoteSocket: string,
	): Promise<Tunnel> {
		const key = `${target}\0${localSocket}`;
		return inForwardTurn(key, () =>
			askForward(key, target, localSocket, remoteSocket),
		);
	}

	/** The opening itself, in the socket's turn. */
	async function askForward(
		key: string,
		target: string,
		localSocket: string,
		remoteSocket: string,
	): Promise<Tunnel> {
		// the master takes a second ask for the same forward as done already: the old one goes first
		await sharedForwards.get(key)?.();
		const line = await shared.forward(target);
		const forward = `${localSocket}:${remoteSocket}`;
		const ask = (op: "forward" | "cancel") => {
			const child = spawnProcess(
				"ssh",
				forwardArgs(line.configFile, op, forward),
			);
			closeAfterExit(child, PIPE_GRACE_MS);
			return collectScript(child, {
				timeoutMs: FORWARD_TIMEOUT_MS,
				who: nameFor(target),
			});
		};
		try {
			const asked = await ask("forward");
			if (asked.code !== 0)
				throw new NeoError(
					"UNAVAILABLE",
					`neod could not open the connection to the program on ${nameFor(target)}`,
				);
		} catch (error) {
			line.release();
			throw error;
		}
		const listeners: Array<(code: number | null, stderr: string) => void> = [];
		let over: { code: number | null } | undefined;
		let ending: Promise<void> | undefined;
		/** In the socket's turn only. `cancel`: the connection is still there and is told to stop listening. */
		const stop = (code: number | null, cancel: boolean): Promise<void> => {
			ending ??= (async () => {
				if (cancel) await ask("cancel").catch(() => {});
				await rm(localSocket, { force: true }).catch(() => {});
				sharedForwards.delete(key);
				line.release();
				over = { code };
				for (const cb of listeners.splice(0)) cb(code, "");
			})();
			return ending;
		};
		const end = (code: number | null, cancel: boolean) =>
			inForwardTurn(key, () => stop(code, cancel));
		sharedForwards.set(key, () => stop(null, true));
		void line.ended.then(() => end(SSH_FAILED, false));
		return {
			close() {
				void end(null, true);
			},
			onExit(cb) {
				if (over) cb(over.code, "");
				else listeners.push(cb);
			},
			stderr: () => "",
		};
	}

	/** One tmux command over ssh without a terminal. Only ssh's own failure throws. */
	const tmux = async (targetId: string | undefined, ...args: string[]) =>
		tmuxAt(await endpointOf(targetId), ...args);

	/** Targets that are listed without the repositories until then; `wait`: the last one a look that did not finish led to. */
	const noRepo = new Map<string, { until: number; wait: number }>();

	/**
	 * A listing with the look for repositories. The look is decoration: whatever happens to it, what tmux said stands, and the
	 * next listing goes without. So a wait is set before the call and only a call that reports back takes it away; this also
	 * keeps a second look from running beside one that is out. The wait grows only when the listing was out and the look did
	 * not finish: a call that fails before says nothing about the look. A look that never began counts for nothing.
	 */
	async function looked(
		ep: Endpoint,
		files: SshFiles,
		args: string[],
	): Promise<ExecResult & { said: string } & RepoListing> {
		const key = ep.target ?? "host";
		const before = noRepo.get(key);
		const asked = Date.now();
		// 0: no look has failed to finish yet
		const last = before?.wait ?? 0;
		noRepo.set(key, { wait: last, until: asked + (last || REPO_RETRY_MS) });
		const notCounted = () => {
			if (before) noRepo.set(key, before);
			else noRepo.delete(key);
		};
		const remote = remoteCommand(
			"sh",
			"-c",
			LIST_REPO_SCRIPT,
			"neo-list",
			...ep.tmux,
			...args,
		);
		const raw: ExecResult & { stopped?: true } = await execOn(
			files,
			sshArgsFor(ep, files, false, remote),
			LIST_MAX_BYTES + LIST_REPO_BYTES,
		);
		const { whole, done } = splitRepoLines(raw.stdout);
		// ssh's own failure, before anything of the script ran (not the time limit: the script may be why)
		if (!whole && !raw.stopped && raw.code === SSH_FAILED) notCounted();
		// Behind the end of the listing all of it is here and tmux succeeded, however the call ended then.
		const result = ended(ep, files, whole ? { ...raw, code: 0 } : raw);
		if (raw.code === 0 && done) noRepo.delete(key);
		else if (whole && !done) {
			const wait = last ? Math.min(last * 2, REPO_RETRY_MAX_MS) : REPO_RETRY_MS;
			noRepo.set(key, { wait, until: asked + wait });
		} else if (result.code === COMMAND_NOT_FOUND || NO_SERVER.test(raw.stderr))
			notCounted();
		const split = splitRepoLines(result.stdout);
		return {
			...result,
			stdout: split.listing,
			repos: split.repos,
			done: split.done,
		};
	}

	async function tmuxAt(
		ep: Endpoint,
		...args: string[]
	): Promise<ExecResult & { said: string } & Partial<RepoListing>> {
		const key = ep.target ?? "host";
		const listing = args[0] === "list-sessions";
		const files = await openIdentity(ep);
		try {
			const run = async () => {
				const remote =
					ep.server && args[0] === "new-session"
						? remoteCommand(
								"sh",
								"-c",
								SERVER_TMUX_START,
								"neo-tmux",
								VM_TMUX_CONF,
								...args,
							)
						: remoteCommand(...ep.tmux, ...args);
				return ended(
					ep,
					files,
					await execOn(
						files,
						sshArgsFor(ep, files, false, remote),
						listing ? LIST_MAX_BYTES + LIST_REPO_BYTES : undefined,
					),
				);
			};
			// asked here, with nothing to wait for before the wait is set
			const look = listing && (noRepo.get(key)?.until ?? 0) <= Date.now();
			const result = look ? await looked(ep, files, args) : await run();
			const missing =
				result.code === COMMAND_NOT_FOUND &&
				Boolean(ep.server || ep.vm) &&
				(await lookedForTmux(ep, files));
			if (ep.server && missing) {
				// Told to the resolver (the server's sessions are kept in neod from now on); a create falls back to that at once.
				if (ep.target !== undefined) resolver?.tmuxMissing?.(ep.target);
				throw new TmuxMissingError(
					"tmux is not installed on the server; its sessions are kept in neod instead",
				);
			}
			if (ep.vm && missing) {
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

	/** Whether the computer says for certain that tmux is not on it; a question that fails says nothing. */
	async function lookedForTmux(ep: Endpoint, files: SshFiles) {
		const remote = remoteCommand("sh", "-c", LOOK_FOR_TMUX);
		const result = ended(
			ep,
			files,
			await execOn(files, sshArgsFor(ep, files, false, remote)),
		);
		return /^neo-tmux:missing$/m.test(result.stdout);
	}

	const tmuxOk = async (targetId: string | undefined, ...args: string[]) => {
		const result = await tmux(targetId, ...args);
		if (result.code !== 0) {
			throw new Error(`tmux ${args[0]} failed: ${result.said.trim()}`);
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
			if (ep.vm || ep.server) {
				for (const [name, value] of TMUX_LIVE_SETTINGS) {
					// files of their own for each call: a folder with a saved password is for one ssh
					const files = await openIdentity(ep);
					try {
						const result = await execOn(
							files,
							sshArgsFor(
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
						// a refused password is marked wherever it shows up
						if (ep.server)
							failureOf(ep, files, result.code, result.stderr, silent(result));
					} finally {
						await files.dispose();
					}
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
			const result = ended(
				ep,
				files,
				await execOn(files, sshArgsFor(ep, files, false, remote)),
			);
			parsePasteAnswer(result.stdout, result.said, told(files));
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
				sshArgsFor(ep, files, false, undefined, [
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

	/** Whether the target is a saved server whose sessions are kept in neod (and so are not in tmux). */
	async function keptInNeod(targetId: string | undefined): Promise<boolean> {
		if (targetId === undefined || !SERVER_TARGET.test(targetId)) return false;
		return (await endpointOf(targetId)).server?.keep === "neod";
	}

	/**
	 * Whether only neod can hold a session of the target: the owner keeps the server's sessions in neod. A server kept there because
	 * tmux was not found may still run a tmux server with sessions from before, so only the server can say that one is gone.
	 */
	async function onlyInNeod(targetId: string | undefined): Promise<boolean> {
		if (targetId === undefined || !SERVER_TARGET.test(targetId)) return false;
		const { server } = await endpointOf(targetId);
		return server?.keep === "neod" && !server.noTmux;
	}

	/** One ssh command with pipes, as the caller's `RemoteProcess`: the key files go with the process, ssh failing is `exited.failure`. */
	async function pipedProcess(
		ep: Endpoint,
		argv: (files: SshFiles) => string[],
		/** A failure of this kind of call that says more than ssh's own; `silent`: nothing came from the far side. */
		failureSaid?: (
			code: number | null,
			stderr: string,
			silent: boolean,
		) => Error | undefined,
	): Promise<RemoteProcess> {
		const files = await openIdentity(ep);
		let child: ChildProcess;
		try {
			child = startProcess(files, argv(files));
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
			child.once("close", (code) => {
				// a socket counts what it has read, whoever takes it
				const silent = !(child.stdout as { bytesRead?: number }).bytesRead;
				// what ssh ended on counts for the sign-in first, whatever is told afterwards
				const failure = failureOf(
					ep,
					files,
					code,
					stderr,
					code === null && silent,
				);
				resolve({
					code,
					stderr: hidden(files) ? "" : stderr,
					failure: failureSaid?.(code, stderr, silent) ?? failure,
				});
			});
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
	}

	/** A follower as the caller's `RemoteProcess` (`spawnServerScript` while the server is held): it has no sign-in of its own. */
	async function followedProcess(
		target: string,
		words: string[],
	): Promise<RemoteProcess> {
		const line = await shared.channel(target);
		let child: ChildProcess;
		try {
			child = follow(line, words);
		} catch (error) {
			line.release();
			throw error;
		}
		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < REMOTE_STDERR_BYTES) stderr += chunk.toString("utf8");
		});
		child.stdin?.on("error", () => {});
		child.stdout?.on("error", () => {});
		const exited = new Promise<RemoteExit>((resolve) => {
			const over = (code: number | null) => {
				line.release();
				resolve({
					code,
					stderr: "",
					...(code === SSH_FAILED
						? { failure: followerFailure(target, stderr) }
						: {}),
				});
			};
			child.once("error", () => over(null));
			child.once("close", over);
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
	}

	/**
	 * The sessions in the answer of `tmux list-sessions`; a tmux server that is not running has none. The answer is another
	 * computer's words: its size, its rows and every field are limited, and a line that cannot be shown is left out. `ownOnly`:
	 * only the sessions neod named (a saved server is somebody else's computer).
	 */
	function sessionsOf(
		result: ExecResult & { said: string } & Partial<RepoListing>,
		ownOnly = false,
	): RemoteSession[] {
		if (result.code !== 0) {
			if (NO_SERVER.test(result.stderr)) return [];
			throw new Error(`tmux list-sessions failed: ${result.said.trim()}`);
		}
		const { stdout: listing, repos, done } = result;
		if (Buffer.byteLength(listing) > LIST_MAX_BYTES)
			throw new Error("tmux list-sessions answered too much");
		const own: RemoteSession[] = [];
		const others: RemoteSession[] = [];
		for (const [at, line] of listing.split("\n").entries()) {
			const match = LIST_LINE.exec(line);
			if (!match) continue;
			// The VS Code server's own tmux session is not a shell of the owner's.
			if (match[1] === VSCODE.TMUX_SESSION) continue;
			const [, name = "", created = "", attached = "", command = "", cwd = ""] =
				match;
			const createdAt = Number(created) * 1000;
			const attachedClients = Number(attached);
			if (
				!Number.isSafeInteger(createdAt) ||
				!Number.isSafeInteger(attachedClients) ||
				name.length > LIST_NAME_MAX ||
				shownText(name, LIST_NAME_MAX) !== name
			)
				continue;
			const bare = name.startsWith("neo-") ? name.slice(4) : "";
			const id = SessionId.safeParse(bare).success ? bare : null;
			if (id === null && ownOnly) continue;
			const found = repos?.get(at);
			// the first 200 lines are looked at; "none" is said only of a line that was, by a look that finished
			const repo =
				found !== undefined
					? shownText(found, LIST_COMMAND_MAX) || null
					: done && at < 200
						? null
						: undefined;
			(id === null ? others : own).push({
				id,
				name,
				createdAt,
				attachedClients,
				paneCommand: shownText(command, LIST_COMMAND_MAX) || null,
				cwd: shownText(cwd, LIST_CWD_MAX),
				...(repo === undefined ? {} : { repo }),
			});
		}
		return [...own, ...others].slice(0, LIST_MAX_SESSIONS);
	}

	/** Puts neod's tmux settings on a saved server the first time (unless the file is there); best effort, tmux has its defaults without. */
	async function writeServerConf(ep: Endpoint): Promise<void> {
		const key = ep.target ?? "";
		if (confWritten.has(key)) return;
		// a saved password that cannot log in fails the create here, not after a second try
		if (ep.server) await loggedIn(ep.server);
		confWritten.add(key);
		try {
			const conf = await (options.tmuxConf
				? options.tmuxConf()
				: readFile(HOST_TMUX_CONF, "utf8").catch(() => null));
			if (conf === null || conf === "") return;
			const files = await openIdentity(ep);
			try {
				const result = await execOn(
					files,
					sshArgsFor(
						ep,
						files,
						false,
						remoteCommand(
							"sh",
							"-c",
							WRITE_CONF_SCRIPT,
							"neo-conf",
							VM_TMUX_CONF,
							conf,
						),
					),
				);
				// a refused password is marked here too, so that the create that follows does not send it again
				if (ep.server)
					failureOf(ep, files, result.code, result.stderr, silent(result));
				// ssh or the script failing is a result, not a throw
				if (result.code !== 0) confWritten.delete(key);
			} finally {
				await files.dispose();
			}
		} catch {
			// the session itself works without it; the next create tries again
			confWritten.delete(key);
		}
	}

	/** The command of an in-neod session: the login shell, or `cd <cwd> && exec sh -c <command>`; every word quoted. */
	function loginCommand(spec: TerminalSpec): string | undefined {
		if (spec.cwd === undefined && spec.command === undefined) return undefined;
		const run = spec.command
			? `exec sh -c ${shellQuote(spec.command)}`
			: 'exec "$SHELL" -l';
		return spec.cwd ? `cd ${shellQuote(spec.cwd)} && ${run}` : run;
	}

	/**
	 * A session kept in neod on a saved server (no tmux there, or the owner chose it): `ssh -tt` under a pty of this process, held by
	 * the store that keeps container shells. It ends when ssh does. A connection that fails before the shell shows anything is the
	 * create's own failure and told as ssh's, not left as a tab that ended.
	 */
	async function startInNeod(ep: Endpoint, spec: TerminalSpec): Promise<void> {
		const files = await openIdentity(ep);
		let pty: IPty;
		try {
			const args = sshArgsFor(ep, files, true, loginCommand(spec));
			pty = startPty(ep, files, args, { cols: 80, rows: 24 });
		} catch (error) {
			await files.dispose();
			throw error;
		}
		const gone = new Promise<void>((resolve) => {
			pty.onExit(() => {
				// A key file that cannot be removed has nowhere to go: the shell is over either way.
				void files
					.dispose()
					.catch(() => {})
					.finally(() => {
						shellFiles.delete(gone);
						resolve();
					});
			});
		});
		shellFiles.add(gone);
		let seen = "";
		let watch: ReturnType<IPty["onData"]> | undefined;
		let exited = false;
		// ssh's own failure is text on the pty followed by exit 255 within moments; a shell that shows its prompt stays. So the create
		// waits for the first output and a short grace for the exit: no output at all for a while (a slow login) counts as a shell.
		const outcome = new Promise<number | null>((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(
				() => resolve(null),
				CONNECT_WAIT_MS,
			);
			let graced = false;
			watch = pty.onData((data) => {
				seen = (seen + Buffer.from(chunkOf(data)).toString("utf8")).slice(
					-4096,
				);
				if (graced || seen.trim() === "") return;
				graced = true;
				clearTimeout(timer);
				timer = setTimeout(() => resolve(null), EXIT_GRACE_MS);
			});
			pty.onExit(({ exitCode, signal }) => {
				exited = true;
				clearTimeout(timer);
				resolve(signal ? null : exitCode);
			});
		});
		shells.start(spec.id, ep.target ?? "", pty, { paneCommand: "ssh" });
		const code = await outcome;
		// only the start is watched: the store reads the session's output from here on
		watch?.dispose();
		// an ssh that runs may still be logging in: its end is judged where it ends (`startPty`)
		const failure = exited
			? failureOf(ep, files, code, failureLines(seen), false)
			: undefined;
		if (failure) throw failure;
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
			if (ep.server) {
				if (shells.has(spec.id)) return;
				if (ep.server.keep === "neod") return startInNeod(ep, spec);
				await writeServerConf(ep);
			}
			const name = tmuxName(SessionId.parse(spec.id));
			let result: Awaited<ReturnType<typeof tmuxAt>>;
			try {
				result = await tmuxAt(
					ep,
					"new-session",
					"-d",
					"-s",
					name,
					...(spec.cwd ? ["-c", spec.cwd] : []),
					...(spec.command ? ["--", spec.command] : []),
				);
			} catch (error) {
				// No tmux on the server: the session is kept in neod instead (the resolver was told, so the next ones start there at once).
				if (ep.server && error instanceof TmuxMissingError)
					return startInNeod(ep, spec);
				throw error;
			}
			if (result.code !== 0 && !result.stderr.startsWith("duplicate session")) {
				throw new Error(`tmux new-session failed: ${result.said.trim()}`);
			}
			await settleBounded(ep, true);
		},

		async list(targetId) {
			if (targetId !== undefined && SERVER_TARGET.test(targetId)) {
				// The sessions kept in neod are listed without ssh; a server that keeps its sessions in tmux is asked for those too.
				const ep = await endpointOf(targetId);
				const kept = shells.list(targetId);
				if (ep.server?.keep === "neod") return kept;
				try {
					return [
						...sessionsOf(
							await tmuxAt(ep, "list-sessions", "-F", LIST_FORMAT),
							true,
						),
						...kept,
					];
				} catch (error) {
					if (error instanceof TmuxMissingError) return kept;
					throw error;
				}
			}
			return sessionsOf(
				await tmux(targetId, "list-sessions", "-F", LIST_FORMAT),
			);
		},

		async has(id, targetId) {
			if (shells.has(id)) return "running";
			if (await onlyInNeod(targetId)) return "no-session";
			const result = await tmux(targetId, "has-session", "-t", exact(id));
			if (result.code === 0) return "running";
			if (NO_SESSION.test(result.stderr)) return "no-session";
			if (NO_SERVER.test(result.stderr)) return "no-server";
			throw new Error(`tmux has-session failed: ${result.said.trim()}`);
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
			// A session kept in neod is attached in this process, whatever its target
			const kept = shells.attach(id, attachOptions);
			if (kept) return kept;
			const ep = await endpointOf(attachOptions.target);
			if (ep.server?.keep === "neod")
				throw new NeoError(
					"NOT_FOUND",
					ep.server.noTmux
						? "tmux was not found on the server, so this session cannot be opened now. It is kept; test the server again once tmux is there."
						: "The shell on the server has ended",
				);
			// A session that was there before neo was upgraded runs in a server with the old settings.
			await settleBounded(ep);
			let closed = false;
			const remote = remoteCommand(
				...ep.tmux,
				// Never `new-session -A`: a session that vanished must not come back as a new, empty shell under the old id.
				"attach-session",
				...(control ? [] : ["-r"]),
				"-t",
				`=${name}`,
			);
			const files = await openIdentity(ep, {
				signal: attachOptions.signal,
				waiting: attachOptions.waiting,
			});
			let pty: IPty;
			try {
				const args = [...ATTACH_ALIVE, ...sshArgsFor(ep, files, true, remote)];
				pty = startPty(ep, files, args, {
					cols: attachOptions.cols,
					rows: attachOptions.rows,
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
				// what a closed terminal's ssh still prints while it runs out is nobody's
				else if (!closed) early.push(chunk);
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
					closed = true;
					onData = undefined;
					if (exited) return pty.kill();
					release(ep, files, pty);
				},
			};
		},

		async storePaste({ target, name, size, stream, signal }) {
			// The same ssh account and key as the session itself: the file lands on the machine the session runs on, as its user.
			const ep = await endpointOf(target);
			const files = await openIdentity(ep, { signal }).catch((error) => {
				// the upload was stopped while it waited for another sign-in
				if (signal?.aborted)
					throw new NeoError("UNAVAILABLE", "The upload was stopped");
				throw error;
			});
			try {
				const remote = remoteCommand(
					"sh",
					"-c",
					PASTE_SCRIPT,
					...pasteArgs("store", name, size),
				);
				const child = startProcess(files, sshArgsFor(ep, files, false, remote));
				return await driveScript(child, {
					stream,
					signal,
					onExit: (code, stderr, stdout) => {
						const failure = failureOf(
							ep,
							files,
							code,
							stderr,
							code === null && stdout === "",
						);
						if (failure) throw failure;
					},
					shown: (text) => scrubbed(files, text),
					told: told(files),
				});
			} finally {
				await files.dispose();
			}
		},

		async runScript(run) {
			const ep = await machineEndpointOf(run.target, run.savedServer);
			if (ep.server) {
				const target = ep.target as string;
				const words = [
					"sh",
					"-c",
					run.script,
					"neo-script",
					...(run.args ?? []),
				];
				return onShared(target, run.signal, words, async (child, line) => {
					const onLine = run.onLine;
					const result = await collectScript(child, {
						who: nameFor(target),
						stdin: run.stdin,
						timeoutMs: run.timeoutMs,
						signal: run.signal,
						onLine: onLine && ((text) => onLine(line.scrub(text))),
						onExit: (code, stderr) => {
							if (code === SSH_FAILED) throw followerFailure(target, stderr);
						},
					});
					// nothing of a server's error output is kept
					return {
						code: result.code,
						stdout: line.scrub(result.stdout),
						stderr: "",
					};
				});
			}
			const files = await openIdentity(ep);
			try {
				const remote = remoteCommand(
					"sh",
					"-c",
					run.script,
					"neo-script",
					...(run.args ?? []),
				);
				const child = spawnProcess("ssh", sshArgsFor(ep, files, false, remote));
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
			const ep = await machineEndpointOf(read.target, read.savedServer);
			if (ep.server) {
				const target = ep.target as string;
				const words = [
					"sh",
					"-c",
					CLAUDE_READ_SCRIPT,
					"neo-script",
					...claudeReadArgs(read),
				];
				return onShared(target, read.signal, words, async (child) => {
					const result = await collectBytes(child, {
						who: nameFor(target),
						maxBytes: read.maxBytes,
						timeoutMs: read.timeoutMs ?? CLAUDE_READ_TIMEOUT_MS,
						signal: read.signal,
						onExit: (code, stderr) => {
							if (code === SSH_FAILED) throw followerFailure(target, stderr);
						},
					});
					return parseClaudeRead(result.code, result.stdout);
				});
			}
			const files = await openIdentity(ep);
			try {
				const remote = remoteCommand(
					"sh",
					"-c",
					CLAUDE_READ_SCRIPT,
					"neo-script",
					...claudeReadArgs(read),
				);
				const child = spawnProcess("ssh", sshArgsFor(ep, files, false, remote));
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

		async openTunnel({ target, localSocket, remoteSocket, savedServer }) {
			// Both paths go into one ssh option (`-L local:remote`): plain absolute paths, nothing that ssh could split or expand.
			checkSocketPaths(localSocket, remoteSocket);
			if (savedServer === true && SERVER_TARGET.test(target))
				return openSharedForward(target, localSocket, remoteSocket);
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
			// a session kept in neod has no pane to ask
			if (shells.has(id) || (await keptInNeod(target))) return null;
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
			return pipedProcess(ep, (files) =>
				sshArgsFor(ep, files, false, remoteCommand(...command), [], true),
			);
		},

		async spawnServerScript({ target, script, args }) {
			const notAServer = () =>
				new NeoError("INVALID", "Only a saved server takes this");
			if (!SERVER_TARGET.test(target)) throw notAServer();
			const ep = await endpointOf(target);
			const server = ep.server;
			if (!server) throw notAServer();
			if (shared.active(target))
				return followedProcess(target, [
					"sh",
					"-c",
					script,
					"neo-script",
					...(args ?? []),
				]);
			let held: SshFiles | undefined;
			const child = await pipedProcess(ep, (files) => {
				held = files;
				const words = ["sh", "-c", script, "neo-script", ...(args ?? [])];
				return sshArgsFor(ep, files, false, remoteCommand(...words));
			});
			const files = held as SshFiles;
			const unproven = () =>
				isServerFiles(files) && awaitsLogin(hopsOf(server), files);
			const signedIn = isServerFiles(files)
				? files.askpass?.signedIn
				: undefined;
			return {
				...child,
				...(signedIn ? { signedIn } : {}),
				// as for a closed terminal (`release`): an ssh that was given a saved password and has no login yet runs on until it
				// has one, or ssh or the sign-in limit ends it; ended now, a good password would count as refused (D5b)
				kill() {
					if (signedIn && unproven()) void signedIn.then(() => child.kill());
					else child.kill();
				},
			};
		},

		async openSftp(target) {
			if (!SERVER_TARGET.test(target))
				throw new NeoError(
					"INVALID",
					"Only a saved server has files over SFTP",
				);
			const ep = await endpointOf(target);
			if (!ep.server)
				throw new NeoError(
					"INVALID",
					"Only a saved server has files over SFTP",
				);
			const server = ep.server;
			return pipedProcess(
				ep,
				(files) => {
					if (!isServerFiles(files))
						throw new Error("the files of a saved server were expected");
					return serverSshArgs(files, { subsystem: "sftp" });
				},
				(code, stderr, silent) =>
					// ssh's own words for a server without the subsystem, or a subsystem whose program is not there
					silent && (code === 127 || NO_SUBSYSTEM.test(stderr))
						? new NeoError(
								"UNAVAILABLE",
								`${nameOf(server)} has no SFTP service, so its files cannot be browsed. The terminal works.`,
							)
						: undefined,
			);
		},

		holdServer(target) {
			if (!SERVER_TARGET.test(target))
				throw new NeoError(
					"INVALID",
					"Only a saved server has a shared connection",
				);
			return shared.hold(target);
		},

		resetServer(target, resetOptions) {
			shared.reset(target, resetOptions);
		},

		async removePaste(target, name) {
			await pasteOneShot(target, "remove", name);
		},

		async sweepPaste(target) {
			await pasteOneShot(target, "sweep");
		},

		kept: (id) => shells.has(id),

		endKept(target, id) {
			return shells
				.list(target)
				.flatMap((session) =>
					session.id !== null &&
					(id === undefined || session.id === id) &&
					shells.kill(session.id)
						? [session.id]
						: [],
				);
		},

		async drain() {
			stopping = true;
			(options.gates ?? loginGates).stop();
			for (const pty of attached.keys()) pty.kill();
			// the sessions kept in neod end with it (a tmux session on a server lives on)
			shells.drain();
			// A program that does not die must not hold the shutdown.
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				// (a run that brings the tmux settings up to date too: its ssh holds a sign-in and a private folder)
				Promise.all([
					...attached.values(),
					...shellFiles,
					...settling.values(),
					shared.drain(),
				]),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
				}),
			]);
			clearTimeout(timer);
		},

		async kill(id, targetId) {
			if (shells.kill(id)) return;
			// a server that keeps its sessions in neod has nothing else: the session is already gone
			if (await onlyInNeod(targetId)) return;
			const result = await tmux(targetId, "kill-session", "-t", exact(id));
			if (
				result.code !== 0 &&
				!NO_SESSION.test(result.stderr) &&
				!NO_SERVER.test(result.stderr)
			) {
				throw new Error(`tmux kill-session failed: ${result.said.trim()}`);
			}
		},

		async capture(id, lines, targetId) {
			if (!Number.isInteger(lines) || lines < 1) {
				throw new Error("lines must be a positive integer");
			}
			const kept = shells.capture(id, lines);
			if (kept !== undefined) return kept;
			if (await keptInNeod(targetId))
				throw new NeoError("NOT_FOUND", "The shell on the server has ended");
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
