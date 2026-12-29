import type { Duplex, Readable, Writable } from "node:stream";
import type { IPty } from "@lydell/node-pty";
import type {
	BootDevice,
	BoxId,
	Container,
	DiskBus,
	DiskCounters,
	DiskPoolName,
	ExportFormat,
	FailedUnit,
	GuestExecRequest,
	GuestExecResult,
	HardwarePatch,
	HardwareResult,
	HelperArgs,
	HelperOp,
	HelperProgress,
	HelperResult,
	HostSample,
	ImageRef,
	InputEvent,
	Keymap,
	LayerCause,
	LayerEndWire,
	LayerPhase,
	Machine,
	MachineDetail,
	NasPoolName,
	OpsFacts,
	PoolName,
	PowerAction,
	Preset,
	SensorFact,
	Snapshot,
	TailscaleStatus,
	TerminalTarget,
	VideoModel,
	VmPoolName,
} from "@neo/shared";
import type { NeoError } from "@neo/shared/errors";
import type { BoxedDocker } from "./box/boxed-docker.js";
import type { ClaudeReadOptions, ClaudeReadResult } from "./claude-read.js";
import type { VolumeReadSpec } from "./docker/volume-read.js";
import type {
	WallGrant,
	WallMode,
	WallPaths,
	WallState,
} from "./docker/wall.js";
import type { LanDriver } from "./lan.js";
import type { DiscLookHooks } from "./libvirt/disc-look.js";
import type { ImagePlaces } from "./libvirt/plain-image.js";
import type { PasteStored, PasteStoreOptions } from "./paste.js";
import type { NeoUnit } from "./real/units.js";
import type {
	KeyForwardingOutcome,
	ServerFacts,
} from "./remote/server-key-install.js";
import type {
	HostKeyProbe,
	ServerAuthReport,
	ServerEndpoint,
	ServerHop,
	ServerPlace,
} from "./remote/server-ssh.js";
import type { RemoteServerDriver } from "./remote/types.js";
import type {
	ReverseTunnelOptions,
	RunScriptOptions,
	RunScriptResult,
	Tunnel,
	TunnelOptions,
} from "./script.js";

export type { ClaudeReadOptions, ClaudeReadResult } from "./claude-read.js";
export type { PasteStored, PasteStoreOptions } from "./paste.js";
export type {
	ReverseTunnelOptions,
	RunScriptOptions,
	RunScriptResult,
	Tunnel,
	TunnelOptions,
} from "./script.js";

export interface MetricsDriver {
	sample(): Promise<HostSample>;
}

/** The cumulative counters of one cgroup v2 scope. `path` is relative to the cgroup root, without a leading slash. */
export interface ScopeCounters {
	path: string;
	/** `usage_usec` of `cpu.stat`: CPU time ever used, microseconds. */
	cpuUsec: number;
	/** `memory.current` less the inactive file cache, like `docker stats`. */
	memoryBytes: number;
	/** `memory.max`; null when there is none. */
	memoryLimitBytes: number | null;
	/** `rbytes` and `wbytes` of `io.stat`, summed over devices: bytes ever read and written. */
	ioReadBytes: number;
	ioWriteBytes: number;
	pids: number | null;
}

/** One reading of the scopes that matter (VMs, containers, services, users), or why there is none. */
export interface ScopeSnapshot {
	/** false: no cgroup v2 here (`reason` says what is missing); `scopes` is empty. */
	available: boolean;
	reason: string | null;
	/** UTC epoch ms of the reading */
	at: number;
	cpuCount: number;
	memTotalBytes: number;
	scopes: ScopeCounters[];
}

/** The numbers of the System tab before neo adds forecasts: what the kernel and systemd say right now. */
export interface RawSystemFacts {
	at: number;
	cpuCount: number;
	load: { one: number; five: number; fifteen: number };
	memory: { totalBytes: number; usedBytes: number };
	swap: { totalBytes: number; usedBytes: number };
	/** `some avg10` of the pressure files, percent; null without them. */
	pressure: { cpu: number | null; memory: number | null; io: number | null };
	uptimeSeconds: number;
	/** Local file systems only: a network mount that has gone away would hang the call. */
	mounts: {
		mount: string;
		fstype: string;
		totalBytes: number;
		usedBytes: number;
	}[];
	sensors: SensorFact[];
	failedUnits: { known: boolean; units: FailedUnit[] };
}

/** Reads cgroup v2, `/proc` and `/sys` for the Activity app. Read-only; nothing here needs root. */
/** One TCP socket of the host's network: its counts since it was made. No address: see `real/tcp-sockets.ts`. */
export interface TcpSocket {
	inode: number;
	sent: number;
	received: number;
	/** Its peer is the NFS service of the NAS. */
	nas: boolean;
}
export interface TcpSockets {
	sockets: TcpSocket[];
	/** There were more sockets than are listed. */
	truncated: boolean;
}

/** What the NFS client says about its mounts: kernel tables only, so reading them asks the NAS nothing. */
export interface NfsTables {
	/** `/proc/self/mountstats`. */
	mountstats: string;
	/** `/proc/self/mountinfo`. */
	mountinfo: string;
	/** Shares these tables hold whether neod set them up or not: the scripted ones of the mock host. */
	shares?: string[];
}

export interface ActivityDriver {
	scopes(): Promise<ScopeSnapshot>;
	facts(): Promise<RawSystemFacts>;
	nfsTables(): Promise<NfsTables>;
	/** The TCP sockets of the host's network; `nas`: the addresses whose NFS service counts as the NAS. */
	tcpSockets(nas: readonly string[]): Promise<TcpSockets>;
	/** The read and write counters of the drives and cgroups since the start of the host, for the counting of disk use. */
	diskCounters(): Promise<DiskCounters>;
}

// ---- hardware metrics (the Hardware tab of the Activity app) ----

/** One CPU thread's cumulative counters and its clock; `core` is the lowest thread of its core (sibling threads share it). */
export interface RawThread {
	id: number;
	core: number;
	/** Jiffies not idle, and all jiffies, since boot (`/proc/stat`). */
	busy: number;
	total: number;
	/** The current clock in MHz; null without cpufreq. */
	mhz: number | null;
	/** Microseconds since boot in the deepest idle state (C3 on the NUC); null without cpuidle. */
	deepIdleUs: number | null;
}

/** Whether one source answered, and when not, a sentence that says why (never the text of an error). */
export interface RawSourceStatus {
	ok: boolean;
	reason: string | null;
}

export interface RawGpu {
	busyPct: number | null;
	mhz: number | null;
	tempC: number | null;
	/** Socket power the GPU's own sensor reports (`PPT` on AMD APUs). */
	powerW: number | null;
	vramUsed: number | null;
	vramTotal: number | null;
	gttUsed: number | null;
	gttTotal: number | null;
}

/** Every counter is cumulative since boot unless the name says otherwise; the rates are the server's work. */
export interface RawHardware {
	/** UTC epoch ms of this reading. */
	at: number;
	threads: RawThread[];
	temps: {
		chip: string;
		label: string;
		celsius: number;
		highCelsius: number | null;
	}[];
	gpu: RawGpu | null;
	memory: {
		/** Pages swapped in and out, major page faults, OOM kills since boot. */
		swapInPages: number | null;
		swapOutPages: number | null;
		majFaults: number | null;
		oomKills: number | null;
		/** Bytes waiting to be written to disk right now (not a counter). */
		dirtyBytes: number | null;
	};
	/** Whole disks; `name` is a series-safe name. */
	disks: {
		name: string;
		readBytes: number;
		writeBytes: number;
		ios: number;
		busyMs: number;
	}[];
	/** NFS mounts; `name` is a series-safe name made from the mount point. */
	nfs: {
		name: string;
		readBytes: number;
		writeBytes: number;
		requests: number;
		rttMs: number;
		/** The other mount points that report the very same counters (one NFS superblock), empty for most. */
		also?: string[];
	}[];
	network: {
		tcpRetrans: number | null;
		tcpInErrs: number | null;
		/** Not counters: the connections, tracked connections (and the table size) and open files right now. */
		established: number | null;
		conntrack: number | null;
		conntrackMax: number | null;
		openFiles: number | null;
	};
	/** cpu, cpufreq, cpuidle, temperature, gpu, memory, disk, nfs, network. */
	sources: Record<string, RawSourceStatus>;
}

export interface RawHardwareFacts {
	pstateMode: string | null;
	governor: string | null;
	boost: string | null;
	energyProfile: string | null;
	cpuModel: string | null;
	threadCount: number;
	coreCount: number;
}

/** Reads `/proc` and `/sys` for the Hardware tab. Read-only; nothing here needs root (RAPL energy is the helper's `power.read`). */
export interface HardwareDriver {
	read(): Promise<RawHardware>;
	facts(): Promise<RawHardwareFacts>;
}

export interface TerminalSpec {
	/** The neo session id (10 chars `[a-z0-9]`); the tmux session is `neo-<id>`. */
	id: string;
	/** "host" now; a machine name after 2b.6. */
	target: string;
	/** Defaults to the login user. */
	user?: string;
	cwd?: string;
	command?: string;
}

/** What `TerminalDriver.has` answers about one session; "no-server": no tmux server runs, so none of the target's sessions. */
export type SessionPresence = "running" | "no-session" | "no-server";

/** One tmux session as the driver sees it, from `tmux list-sessions` / `list-panes`. */
export interface RemoteSession {
	/** The neo id of a `neo-<id>` session; null for a session that was not started by neo (see `adopt`). */
	id: string | null;
	/** The tmux session name as is. */
	name: string;
	/** UTC epoch ms */
	createdAt: number;
	attachedClients: number;
	paneCommand: string | null;
	cwd: string;
	/**
	 * The folder name of the Git repository around `cwd`; null: there is none; absent: it was not looked for, or the look did
	 * not finish.
	 */
	repo?: string | null;
}

/** What the real driver needs from the vault's `SshIdentity` (apps/server/src/vault/identity.ts; that interface satisfies this one). */
export interface HostSshIdentity {
	open(target: { host: string; port: number; user: string }): Promise<{
		keyFile: string;
		knownHostsFile: string;
		dispose(): Promise<void>;
	}>;
}

/** Where a terminal target is reached over ssh right now. */
export interface ResolvedTerminalTarget {
	host: string;
	port: number;
	user: string;
	/** ssh `HostKeyAlias`: the name the machine's host keys are trusted under (so another IP is not another machine). */
	hostKeyAlias: string | null;
	/**
	 * A box (a second server of this panel): the key of its own and its host key come with the target, ssh trusts nothing else
	 * (`StrictHostKeyChecking=yes`, no first use) and nothing but terminal sessions and pasted files may run over it. Without it
	 * the target is a VM, reached with the vault's key.
	 */
	pinned?: PinnedSshTarget;
	/**
	 * A saved ssh server: reached through the generated ssh config of `remote/server-ssh.ts` (its key and pinned host key, and a jump
	 * host when it has one). `host`, `port` and `user` repeat the endpoint's. Only sessions, pasted files and the sftp subsystem run over it.
	 */
	server?: ResolvedServer;
}

/** How a saved server is reached, and where its sessions live. */
export interface ResolvedServer {
	endpoint: ServerEndpoint;
	/** `tmux`: in neod's own tmux server on the server (as a machine's). `neod`: an `ssh -tt` login shell kept by this process. */
	keep: "tmux" | "neod";
	/** `keep` is `neod` only because tmux was not found there: tmux sessions from before may still run on the server. */
	noTmux?: boolean;
	/** The owner's name for the server and for its jump host, for the sentences of a failure (`web-02`); the address when missing. */
	label?: string;
	jumpLabel?: string;
	/** Told what a login with a saved password came to (once per login check), before the calls that wait for it go on. */
	report?: (r: ServerAuthReport) => void;
}

/** The terminal key of a box and the host key it is pinned to. The private key is never logged and never put in a message. */
export interface PinnedSshTarget {
	/** The OpenSSH private key (box 1's terminal key for this box). */
	privateKey: string;
	/** `ssh-ed25519 AAAA...`: the only host key accepted. */
	hostKey: string;
}

/** Turns a terminal target other than `host` (a VM) into an address, and lists the targets (2b.6). */
export interface TerminalTargetResolver {
	/** Throws a `NeoError` when the target is unknown, stopped or has no address yet. */
	resolve(target: string): Promise<ResolvedTerminalTarget>;
	/** The VM targets (the host is added by the driver). */
	targets(): Promise<TerminalTarget[]>;
	/** A session command found no tmux in the target (exit 127): the resolver remembers it. */
	tmuxMissing?(target: string): void;
}

export interface AttachOptions {
	/** The terminal target; the host when missing. */
	target?: string;
	mode: "control" | "mirror";
	cols: number;
	rows: number;
	/** Saved servers: fires when whoever attaches went away, so that a sign-in it waits for is not followed by its own. */
	signal?: AbortSignal;
	/** Saved servers: told when the attach starts to wait for another sign-in with the same password, and when that is over. */
	waiting?(on: boolean): void;
	/**
	 * Mock only: false skips replaying the kept output to this attachment. The caller sets it when it switches
	 * between control and mirror and already shows that output; tmux repaints the screen by itself.
	 */
	replay?: boolean;
}

export interface PtyAttachment {
	/** Stops reading the program's output (backpressure from a slow socket); `resume` continues. */
	pause(): void;
	resume(): void;
	onData(cb: (chunk: Uint8Array) => void): void;
	onExit(cb: (code: number | null) => void): void;
	write(data: Uint8Array | string): void;
	resize(cols: number, rows: number): void;
	close(): void;
}

/** A command that runs on a machine of the terminal targets (see `TerminalDriver.spawnRemote`). */
export interface RemoteProcess {
	/** The command's standard input; `end()` it when all is written. */
	stdin: Writable;
	/** The command's standard output. */
	stdout: Readable;
	/** Resolves once the command and the connection are gone (and the key files with them); never rejects. */
	exited: Promise<RemoteExit>;
	/** Stops the connection now. The command on the machine sees its input end (or a hang-up). */
	kill(): void;
}

export interface RemoteExit {
	/** The exit code; null when the connection was killed. 255 with a `failure` is ssh itself failing. */
	code: number | null;
	/** What ssh and the command wrote to standard error (the first 64 KiB). */
	stderr: string;
	/** Set when ssh itself failed (no connection, no authentication, the pinned host key changed): a message fit for the owner. */
	failure?: Error;
}

export interface SpawnRemoteOptions {
	/** The terminal target (a machine name); never `host`. */
	target: string;
	/** The command and its arguments: every word is quoted for the remote shell, none can start another command. */
	command: string[];
}

export interface TerminalDriver {
	/** Creates the tmux session if it is missing; idempotent. */
	ensure(spec: TerminalSpec): Promise<void>;
	/** The sessions of a target (the host when missing). */
	list(target?: string): Promise<RemoteSession[]>;
	/**
	 * Asks for exactly one session, before it counts as ended because a listing missed it. "no-session" and "no-server" are
	 * tmux's own answer (for a shell neod keeps itself: neod's); every other answer, a failure and a timeout throw.
	 */
	has(id: string, target?: string): Promise<SessionPresence>;
	/** Renames a session that neo did not start (`RemoteSession.id` null) to `neo-<id>`, so every other call can address it. */
	adopt(name: string, id: string, target?: string): Promise<void>;
	attach(id: string, options: AttachOptions): Promise<PtyAttachment>;
	kill(id: string, target?: string): Promise<void>;
	/** The last `lines` lines of the pane, ANSI preserved. */
	capture(id: string, lines: number, target?: string): Promise<string>;
	/** The host and the enrolled machines. Without it the host is the only target. */
	targets?(): Promise<TerminalTarget[]>;
	/** Gives a driver that has none the resolver of VM targets (the app builds it once the machines are known). */
	useResolver?(resolver: TerminalTargetResolver): void;
	/**
	 * Ends the shells neod keeps itself for a target (a saved server without tmux), or only the one named; returns their ids.
	 * Nothing is asked of the server for it, so it works for one that is gone or refuses.
	 */
	endKept?(target: string, id?: string): string[];
	/** Whether neod keeps the session's shell itself: it is in no tmux, and ends with its ssh or with neod. */
	kept?(id: string): boolean;
	/** Shutdown: ends the programs still attached and resolves once their key files are gone. Sessions on the host live on. */
	drain?(): Promise<void>;
	/**
	 * Stores a pasted file on the machine of `options.target` (as the session's login user, in a private folder there) and
	 * says where it is. Without it a target cannot take pasted files. It never writes anywhere but that machine: a failure
	 * to reach it is an error, not a fallback.
	 */
	storePaste?(options: PasteStoreOptions): Promise<PasteStored>;
	/** Deletes one stored paste file (after an upload broke off); best effort. */
	removePaste?(target: string | undefined, name: string): Promise<void>;
	/** Deletes our paste files older than 24 h on a target; best effort. */
	sweepPaste?(target?: string): Promise<void>;
	/**
	 * Runs a sh script as the login user of a target (over the same ssh as its sessions). Without it a target cannot run the
	 * VS Code server. ssh itself failing (no route, refused key, a changed host key) is a `NeoError`, not a result.
	 */
	runScript?(options: RunScriptOptions): Promise<RunScriptResult>;
	/**
	 * Reads a byte range of a Claude Code transcript below the login user's home on a target, as raw bytes (the Claude session
	 * web view). Only a path of the transcript pattern is accepted (`NeoError("INVALID")` before anything runs); null when
	 * the file does not exist; ssh failing throws like `runScript`.
	 */
	readClaudeTranscript?(
		options: ClaudeReadOptions,
	): Promise<ClaudeReadResult | null>;
	/** Forwards a loopback port of this host to a loopback port of a machine (`ssh -N -L`); the host needs none. */
	openTunnel?(options: TunnelOptions): Promise<Tunnel>;
	/**
	 * Makes a unix socket on a machine lead to one of this host (`ssh -N -R`), so a program of the machine's login user can
	 * reach a neo process that listens here. The forward lives as long as its ssh connection.
	 */
	openReverseTunnel?(options: ReverseTunnelOptions): Promise<Tunnel>;
	/** The current directory of the session's pane (`tmux display -p '#{pane_current_path}'`), or null when it cannot be read. */
	paneCwd?(id: string, target?: string): Promise<string | null>;
	/**
	 * Runs a command on a machine (not the host) over the same ssh account, key and pinned host key as its terminal
	 * sessions, with pipes for its input and output. This is how the file browser reaches a machine's file system. It
	 * opens nothing new on the machine: one ssh connection per call, closed when the command ends.
	 */
	spawnRemote?(options: SpawnRemoteOptions): Promise<RemoteProcess>;
	/**
	 * The pretend machines of the mock host are this computer: `spawnRemote` runs its command here. Set by the mock only, so
	 * that nothing runs a machine's file call on the developer's computer.
	 */
	readonly runsHere?: boolean;
	/**
	 * Opens the sftp subsystem of a saved server (`target` is `srv-...`) over its generated ssh config: binary pipes (the SFTP client of
	 * `sftp/` speaks over them), `exited` resolving once the process and its key files are gone. Only a saved server has one; anything
	 * else is refused. ssh itself failing (no route, refused key, a changed host key) shows in `exited.failure`.
	 */
	openSftp?(target: string): Promise<RemoteProcess>;
	/**
	 * Runs one of neod's own fixed sh scripts on a saved server (the "Claude Code" switch of its details), with pipes, over the
	 * same ssh and sign-in rules as its sessions. Only a saved server: `runScript` refuses them without `savedServer`, so nothing
	 * else that works on machines reaches one. `signedIn`: a saved password is not yet accepted; a time limit counts from then.
	 * While the server is held or in use it runs over the shared connection (`holdServer`).
	 */
	spawnServerScript?(
		options: ServerScriptOptions,
	): Promise<RemoteProcess & { signedIn?: Promise<void> }>;
	/**
	 * Holds the one shared connection of a saved server (OpenSSH multiplexing), reference counted. While it is held, every call
	 * with `savedServer` and `spawnServerScript` runs over it and never signs in by itself: `connect` is what signs in. Without a
	 * hold, such a call opens the connection for itself and lets it go. An open forward (`openTunnel`) keeps it too.
	 */
	holdServer?(target: string): ServerHold;
	/**
	 * Ends the shared connection of a saved server now: its settings or its key line changed, or it is gone. `unlessHeld`: a
	 * connection that a holder still uses stays (for a change that only takes a right away, so that the others are not cut).
	 */
	resetServer?(target: string, options?: { unlessHeld?: boolean }): void;
}

export interface ServerHold {
	/** Signs in and opens the connection unless it is there; rejects with why not, in neod's words. */
	connect(): Promise<void>;
	/** Lets go; the last one ends the connection. Safe to call twice. */
	release(): void;
}

export interface ServerScriptOptions {
	/** `srv-...`. */
	target: string;
	script: string;
	/** The words after `neo-script` (`$1`, `$2`, ...). */
	args?: string[];
}

/** What a login with a saved password of one of these calls came to; see `ServerAuthReport`. */
export type ServerReportHandler = (report: ServerAuthReport) => void;

/** Putting neod's key on a saved server, logging in once with the account's password. */
export interface SshServerKeyInstall {
	/** The server (its host key is the pin) and its jump host. */
	target: ServerPlace & { hostKey: string; jump?: ServerHop };
	/** What the owner calls the server and its jump host, for the sentences. */
	name?: string;
	jumpName?: string;
	/** Typed now (a string), or a saved one with its login gate. Never kept, never in argv, env, a log or a message. */
	password: string | { saved: () => string | null; gate: string };
	/** `<type> <base64>` of the public key. */
	publicKeyLine: string;
	/** `neod-<id>`: how neod finds its line again. */
	comment: string;
	/** "VS Code" is on for the server: the line also allows port forwarding. */
	forwarding?: true;
	report?: ServerReportHandler;
	/** Fires when whoever asked went away: a call that waits for another sign-in leaves. */
	signal?: AbortSignal;
}

/**
 * The saved ssh servers, as far as neod's server side needs them beyond terminal sessions and files. Every call goes through
 * the login gates of the saved passwords. Failures: `probe` returns them, `installKey` throws a `NeoError` with the sentence,
 * `test` and `removeKey` throw a `RemoteError` (`serverFailureText` makes its sentence) or a `NeoError`.
 */
export interface SshServerDriver {
	/** First contact: the host key and the offered login methods; sends no secret to the server. */
	probe(
		target: ServerPlace & { jump?: ServerHop },
		report?: ServerReportHandler,
	): Promise<HostKeyProbe>;
	installKey(call: SshServerKeyInstall): Promise<void>;
	test(
		endpoint: ServerEndpoint,
		report?: ServerReportHandler,
		/** Fires when whoever asked went away: a call that waits for another sign-in leaves. */
		signal?: AbortSignal,
	): Promise<ServerFacts>;
	/** The saved password of this server was changed or removed: whoever waits to sign in with it is told so. */
	signInChanged(server: string): void;
	/** Takes neod's line (the one that ends in `comment`) out of the account's `authorized_keys`. */
	removeKey(
		endpoint: ServerEndpoint,
		comment: string,
		report?: ServerReportHandler,
	): Promise<"removed" | "absent">;
	/** Whether neod's line there allows port forwarding ("VS Code" of a server). Only that line's options change. */
	keyForwarding(
		endpoint: ServerEndpoint,
		comment: string,
		forwarding: boolean,
		report?: ServerReportHandler,
	): Promise<KeyForwardingOutcome>;
}

/** One command of the Assistant's host shell (`HostShell.run`). */
export interface HostShellRun {
	/** A UUID that names this call (the file that finds its process group again). */
	id: string;
	/** The command, handed to the shell as one argument. */
	command: string;
	/** An absolute folder to run in; the login user's home when missing. */
	cwd?: string;
	/** The command is ended after this long. */
	timeoutMs: number;
	/** How many bytes of the output come back (the tail is kept). */
	maxOutputBytes: number;
	/** Fires when the owner presses Stop: the command's process group is ended. */
	signal: AbortSignal;
}

export interface HostShellResult {
	/** How the call ended: the command ran to its end, hit the time limit, was stopped, or printed more than the hard limit. */
	status: "exited" | "timeout" | "stopped" | "flooded";
	/** The exit code of the command; null when it was ended before it had one. 128 + n means signal n. */
	exitCode: number | null;
	/** The last `maxOutputBytes` of what the command printed (standard output and error together), as text. */
	output: string;
	/** How many bytes the command printed in all. */
	outputBytes: number;
	/** The output was cut: only its tail is in `output`. */
	truncated: boolean;
	/** The command's process group is confirmed gone (always true for a command that ended by itself). */
	ended: boolean;
}

/**
 * Runs a command as the login user of this host, over the same local ssh the terminal uses, with a clean environment and no
 * input. A command that must end (Stop, time limit) is ended as a whole process group. ssh itself failing throws a `NeoError`.
 */
export interface HostShell {
	run(run: HostShellRun): Promise<HostShellResult>;
}

/**
 * Runs a program to the end; never throws for a non-zero exit.
 * `env`, when given, is the child's entire environment (nothing is inherited from the server); without it the child
 * inherits the server's environment as before. The Docker adapter always passes one (D2).
 */
export type HostExec = (
	file: string,
	args: string[],
	opts?: {
		input?: string;
		timeoutMs?: number;
		env?: Record<string, string>;
		signal?: AbortSignal;
	},
) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * Starts a long-running program and streams its stdout. With `opts.stderr` the child's stderr is a second stream (it is
 * dropped otherwise); `opts.env` is the child's entire environment, as for `HostExec`.
 */
export type SpawnStream = (
	file: string,
	args: string[],
	opts?: {
		env?: Record<string, string>;
		stderr?: boolean;
		stdin?: boolean;
		/** `kill` ends whatever the child has started too (a pipeline behind a shell), not the child alone. */
		group?: boolean;
	},
) => {
	stdout: NodeJS.ReadableStream;
	stderr?: NodeJS.ReadableStream;
	/** With `opts.stdin`: the child's standard input (a pipe). Without it the child's stdin is closed. */
	stdin?: NodeJS.WritableStream;
	kill(): void;
	onExit(cb: (code: number | null) => void): void;
};

export interface RealVmOptions {
	exec?: HostExec;
	spawn?: SpawnStream;
	/** `NEO_TPM_LIVE_SNAPSHOTS=1`: snapshot a running TPM machine (provisional, see L8). */
	tpmLiveSnapshots?: boolean;
	tmpDir?: string;
	/** The root of the host's sysfs (`sys/class/net` under it); tests point it at a fake tree. Defaults to `/`. */
	sysRoot?: string;
	/** Opens the byte stream to a machine's VNC unix socket (default: `net.connect`). A test host whose sockets live in a container brings its own. */
	connectConsole?: (socketPath: string) => Duplex;
	/** Milliseconds between two input messages sent to a screen (default 5). */
	inputDelayMs?: number;
	/** Where the images of the drives are looked at, and by what (tests). */
	images?: ImagePlaces;
}

export interface VmCapabilities {
	arch: "x86_64" | "aarch64";
	accel: "kvm" | "tcg";
	libvirtVersion: string;
	qemuVersion: string;
	hostThreads: number;
	hostMemoryMiB: number;
	bridges: string[];
	natAvailable: boolean;
	presets: Preset[];
	secureBoot: boolean;
	tpmLiveSnapshots: boolean;
	/** What moving a machine to or from this box looks at (absent from a box of an older release). */
	host?: HostFacts;
}

/** The facts of a box that decide whether a machine fits it (see `machines/move.ts`). */
export interface HostFacts {
	/** The processor as libvirt reports it: vendor (`AMD`, `Intel`), model name and feature names. Null where libvirt says nothing. */
	cpu: {
		vendor: string | null;
		model: string | null;
		features: string[];
		/** The named processor models a machine may be given on this box (`usable` in the domain capabilities); empty when unknown. */
		models: string[];
	};
	/** The box can run a UEFI machine (a firmware image is installed) / a machine with a TPM (swtpm is installed). */
	uefi: boolean;
	tpm: boolean;
	/** The default gateway of the box and its hardware address, as the box sees them; null when it has none or cannot tell. */
	gateway: { address: string; mac: string | null } | null;
}

export type VmEvent =
	| { type: "domain"; name: string; event: string; detail: string; at: number }
	| { type: "resync" }
	/**
	 * Something the driver did that the owner should read in the machine's Logs tab, for example a CD that could not be
	 * put back after a snapshot. `code` is stable (for example `cdrom.reinsert-failed`), `message` is one line of text.
	 */
	| { type: "notice"; name: string; code: string; message: string };

export interface DomainSpec {
	name: string;
	uuid: string;
	title: string | null;
	arch: "x86_64" | "aarch64";
	accel: "kvm" | "tcg";
	preset: Preset;
	vcpus: number;
	memoryMiB: number;
	maxMemoryMiB: number;
	firmware:
		| { kind: "bios" }
		| { kind: "uefi"; secureBoot: boolean; nvramTemplate?: string };
	tpm: boolean;
	disks: {
		target: string;
		bus: DiskBus;
		pool: VmPoolName;
		volume: string;
		format: "qcow2" | "raw";
	}[];
	cdroms: { target: string; image: ImageRef | null }[];
	nics: {
		mac: string;
		model: "virtio" | "e1000e";
		source: { kind: "bridge"; bridge: string } | { kind: "nat" };
	}[];
	keymap: Keymap;
	video: VideoModel;
	bootOrder: BootDevice[];
	clipboard: boolean;
	/** UTC epoch ms */
	createdAt: number;
	/** The box the machine is made on; absent or "local" is this server. The drivers of one box ignore it (the composite routes by it). */
	box?: BoxId;
}

export interface PoolInfo {
	name: string;
	path: string;
	active: boolean;
	capacityBytes: number;
	allocationBytes: number;
	availableBytes: number;
}

export interface VolumeInfo {
	name: string;
	path: string;
	format: string;
	capacityBytes: number;
	allocationBytes: number;
	/** UTC epoch ms */
	mtime: number | null;
}

export interface DomainStats {
	name: string;
	uuid: string;
	/** libvirt domain state number */
	state: number;
	/** UTC epoch ms of the sample */
	at: number;
	cpuTimeNs: number;
	vcpus: number;
	balloonCurrentKiB: number | null;
	balloonAvailableKiB: number | null;
	balloonUnusedKiB: number | null;
	blockRdBytes: number;
	blockWrBytes: number;
	netRxBytes: number;
	netTxBytes: number;
}

/**
 * One definition libvirt keeps for a machine and opens its disks by (HOLDINGS in `libvirt/holdings.ts`): the persistent one, the
 * live one of a machine that is not shut off, the one stored with a managed save, and each snapshot (`xml` is then the whole
 * `<domainsnapshot>`: its `<domain>`, its `<inactiveDomain>`, its memory file and its overlay files).
 */
export interface KeptDefinition {
	kind: "persistent" | "live" | "managed-save" | "snapshot";
	xml: string;
}

/** One disk of a machine as its definition for the next start has it (`VmDriver.diskFacts`). */
export interface DiskFacts {
	uuid: string;
	running: boolean;
	/** The file, from the definition as libvirt gives it; "" for a source that is no path. */
	path: string;
	/** The file the machine has open now, which a change of its definition does not move; null while it is off, "" when not known. */
	livePath: string | null;
	/** What the definition says of the file besides its name (`encryption`, `slices`, ...): a change of the file would lose it. */
	sourceParts: string[];
	/** `file`, `block`, `volume`, `network`, ... */
	type: string;
	/** What the definition says the format is, never what the file looks like. */
	format: string;
	readonly: boolean;
	shareable: boolean;
	/** The memory of the machine was saved when it was stopped; the next start takes that up, with the disks it had then. */
	savedState: boolean;
	snapshots: number;
	/** Other machines any of whose definitions name the same file. */
	others: string[];
}

/** The definitions of a machine of this box (only a box's own driver has them: they are not asked across boxes). */
export interface VmKeptDefinitions {
	/** Every definition libvirt keeps for the machine; NOT_FOUND when it is not there. */
	definitions(name: string): Promise<KeptDefinition[]>;
}

/**
 * What the agent of a second box also asks of its own driver for `vm.layer.list`: the backup layers as `backupOverlays` gives them,
 * with the machines whose disk files cannot all be followed (a layer that looks unused may lie under one of them).
 */
export interface VmLayerFacts {
	backupLayers(): Promise<{
		layers: { id: string; volume: string | null; machine: string | null }[];
		unread: string[];
	}>;
	/**
	 * The backup layer files of the machine pool with what each takes on the disk, null where libvirt cannot say. Unlike `volumes`
	 * it goes on when libvirt refuses to refresh the pool (a clone or a transfer runs in it), from the list it has.
	 */
	backupLayerVolumes(): Promise<
		{ volume: string; allocationBytes: number | null }[]
	>;
}

/**
 * Called by a driver method with the volumes of the machine pool it is about to create for a machine (a new disk, a snapshot's
 * overlays and memory file, a backup's scratch file), before it creates them. The agent of a second box locks them there, until the
 * method has returned and a definition names them (HOLDINGS); everyone else passes nothing.
 */
export type VolumeClaim = (volumes: readonly string[]) => Promise<void>;

/** The only way neo talks to libvirt (L1 to L15). Names are validated by the caller's schemas and again by the adapter. */
export interface BackupSnapshot {
	id: string;
	disks: {
		target: string;
		/** The frozen base volume, in the pool of the disk. */
		base: string;
		basePath: string;
		/** The overlay volume the machine writes into meanwhile. */
		overlay: string;
	}[];
}

/**
 * The keeper of a machine's backup layer on another box (`vm.layer.*`): a unit of that box makes the layer, watches the room,
 * and merges it back, also when nobody asks. The driver of a box has it; box 1's own driver has not (its backup job does all
 * of that itself). A backup job uses it instead of `beginBackupSnapshot` and `endBackupSnapshot`, because only it says who
 * started the merge. `id` is the backup job's.
 */
export interface BoxLayerKeeper {
	/** Asked again with the same id it answers the same. `busy`: the refusal passes, ask again later with the same id. */
	begin(
		input: {
			id: string;
			name: string;
			uuid: string;
			targets: string[];
			floorBytes: number;
		},
		opts?: { signal?: AbortSignal },
	): Promise<
		| {
				ok: true;
				disks: { target: string; base: string; overlay: string }[];
		  }
		| { ok: false; reason: string; busy?: boolean }
	>;
	/** Renews the lease and says how the layer stands. The phase is no proof that the disks are whole: only `end` decides. */
	keep(id: string): Promise<{
		phase: LayerPhase;
		cause: LayerCause | null;
		overlayBytes: number;
		freeBytes: number;
	}>;
	/**
	 * Asks for the merge and waits for it; may be asked again and gives the same answer. A backup is good only with
	 * `result: "merged"` and `cause: "asked"`.
	 */
	end(id: string): Promise<LayerEndWire>;
	/** Every backup layer of the box; `held`: a unit works on it now. Nothing for a box that does not know the operations. */
	list(): Promise<{
		layers: {
			id: string;
			volume: string | null;
			machine: string | null;
			held: boolean;
		}[];
		unread: string[];
	}>;
}

export type FreedMemoryResult =
	| { outcome: "added" | "unchanged"; reason: null }
	| { outcome: "left"; reason: string };

export interface VmDriver {
	/** Only the driver of another box (see `BoxLayerKeeper`). */
	layers?: BoxLayerKeeper;
	capabilities(): Promise<VmCapabilities>;
	list(): Promise<Machine[]>;
	get(name: string): Promise<MachineDetail | null>;
	power(name: string, action: PowerAction): Promise<void>;
	/**
	 * What the look at the discs of a machine that starts asks and tells (this server only). A start is refused for a disc that is a link,
	 * never for one that cannot be looked at: that goes to `log`.
	 */
	onDiscLook?(hooks: DiscLookHooks): void;
	watch(listener: (e: VmEvent) => void): () => void;
	define(spec: DomainSpec): Promise<void>;
	/** A machine that runs is forced off first; with `onlyOff` it is refused instead (CONFLICT) and nothing is changed. */
	deleteMachine(
		name: string,
		opts: { deleteDisks: boolean; onlyOff?: boolean },
	): Promise<void>;
	/** The persistent (inactive) definition as libvirt writes it. Never with `--security-info`, so no password is in it (4.3). */
	dumpXml(name: string): Promise<string>;
	/**
	 * Defines a machine from backed-up or rewritten XML (4.3c). `create`: the name and the UUID must be new (CONFLICT).
	 * `replace`: a machine with this name and this UUID must exist and is defined in place (L5: never undefine, so libvirt
	 * never deletes its NVRAM or TPM state). Returns the name and UUID the XML carries.
	 */
	defineXml(
		xml: string,
		mode: "create" | "replace",
	): Promise<{ name: string; uuid: string }>;
	/**
	 * Gives a stopped UEFI machine its own NVRAM file now (libvirt makes it from the template at the first start) and
	 * points the template at the stock firmware file, so the machine no longer needs the NVRAM it was copied from. The
	 * machine stays stopped. A BIOS machine is left alone.
	 */
	materializeNvram(name: string): Promise<void>;
	/**
	 * Writes `freePageReporting='on'` into the saved definition of a machine that says nothing about it, so that memory its guest frees
	 * goes back to the host after its next full stop and start. Nothing is restarted, and the running machine is not changed. A
	 * definition neod cannot safely change is `left` with the reason (see `libvirt/freed-memory.ts`). CONFLICT while a backup or an
	 * update has the machine on a working layer.
	 */
	returnFreedMemory(name: string): Promise<FreedMemoryResult>;
	setTitle(name: string, title: string | null): Promise<void>;
	/** `refresh` re-reads the directory first (`pool-refresh`): the cached numbers lag behind finished work. */
	pools(opts?: { refresh?: boolean }): Promise<PoolInfo[]>;
	/**
	 * Makes the NAS directory pools exactly `dirs` (2c.8): `neo-nas` over the chosen folder and `neo-nas-<8 hex>` over
	 * subfolders. Paths must be absolute and normalised; whether they may be used at all is the server's decision
	 * (`validateNasPath`, `NasService`). A wanted pool is defined, autostarted and started when it is missing or targets
	 * another path; a pool that is no longer wanted is destroyed and undefined. Files are never touched. An empty list
	 * removes every NAS pool.
	 */
	setNasPools(dirs: { pool: NasPoolName; path: string }[]): Promise<void>;
	/**
	 * The pool of machine disks on a data disk (`neo-<slot>`, over a folder of its own that the helper made). `on`: it is defined when it is
	 * not there and started; off: it is stopped, its definition and its files stay. It never starts by itself with the host: libvirt would
	 * start it over the empty folder of a disk that is away, so neod starts it once the disk is there. This server only.
	 */
	setDiskPool(pool: DiskPoolName, on: boolean): Promise<void>;
	/**
	 * What libvirt says about one disk of a machine of this server, asked now and from every definition it keeps: what a move of the disk
	 * is decided by. NOT_FOUND for a machine or a disk that is not there.
	 */
	diskFacts(name: string, target: string): Promise<DiskFacts>;
	/**
	 * The files of a pool. A NAS pool is not re-read unless `refresh` is true (a stalled share would hang every call):
	 * the list is what the pool saw when it was started or last refreshed. Other pools are always re-read.
	 */
	volumes(pool: PoolName, opts?: { refresh?: boolean }): Promise<VolumeInfo[]>;
	/**
	 * A new volume. A raw volume takes its whole capacity at once (libvirt's default), unless `sparse` is set: then it takes nothing
	 * until something is written, as a file with holes (what a copy that leaves the empty parts of a disk out needs).
	 */
	createVolume(
		pool: PoolName,
		name: string,
		capacityBytes: number,
		format: "qcow2" | "raw",
		opts?: { sparse?: boolean },
	): Promise<void>;
	deleteVolume(pool: PoolName, name: string): Promise<void>;
	/**
	 * The machines of this box that hold a volume: a disk of any definition libvirt keeps for them (snapshots and a managed save
	 * included), a base below one of their qcow2 disks, a snapshot's memory file, or an image in a drive (HOLDINGS). Empty for a
	 * volume nothing holds, or one that is not there.
	 */
	volumeHolders(pool: PoolName, volume: string): Promise<string[]>;
	/**
	 * The machines of this box that own the UEFI variables file libvirt names after `name`, or the TPM state of `uuid`: a machine of that
	 * name or UUID, and one that names those files in any definition libvirt keeps for it (a renamed machine keeps the path of its old
	 * name). Reads only. UNAVAILABLE when no owner is known and a machine cannot be read.
	 */
	firmwareHolders(who: { name: string; uuid: string }): Promise<string[]>;
	/**
	 * Makes what was written to the machine storage durable: `sync -f` (syncfs, no root) on a path that this account may read on the file
	 * system of the pool, never a bare `sync` (that would wait for every mount, a stale NAS mount too). Fails (UNAVAILABLE) when the file
	 * system reports a write error, when no readable path of it is found, or when it has not confirmed within `waitMs`; the `sync` is
	 * stopped then and not waited for (the kernel goes on writing).
	 */
	flushPool(pool: VmPoolName, opts: { waitMs: number }): Promise<void>;
	/**
	 * Resize, copy and convert take the volume's format from the caller (`format`: the `driver type` of the disk that uses it, or
	 * what the volume was made as), never from its content: libvirt keeps no format for a file of a directory pool and decides by
	 * the first bytes, which a guest writes into its raw disk (a QED, VMDK, qcow or qcow2 header naming any file of the host).
	 * libvirt's own operation runs only when it takes the volume for the declared format; a raw volume that looks like something
	 * else is copied or grown as bytes; a volume declared qcow2 that is not one is refused (INVALID).
	 */
	resizeVolume(
		pool: PoolName,
		name: string,
		capacityBytes: number,
		format: "qcow2" | "raw",
	): Promise<void>;
	cloneVolume(
		pool: PoolName,
		from: string,
		to: string,
		format: "qcow2" | "raw",
	): Promise<void>;
	/**
	 * libvirtd (root) runs `qemu-img` on the source. Only for images neo made itself: an image of unknown origin goes
	 * through a staging copy and `qemu-img` as the neo user (it can name any file of the host as a backing file). A raw source
	 * whose first bytes look like another format can only be copied as raw (INVALID for qcow2).
	 */
	convertVolume(
		from: { pool: PoolName; volume: string; format: "qcow2" | "raw" },
		to: { pool: PoolName; volume: string; format: "qcow2" | "raw" },
	): Promise<void>;
	uploadVolume(pool: PoolName, name: string, file: string): Promise<void>;
	downloadVolume(pool: PoolName, name: string, file: string): Promise<void>;
	/**
	 * The bytes of a volume's file as a stream (what `downloadVolume` writes to a file, without the file): a raw volume is its
	 * capacity long, a qcow2 volume the size of its file. `bytes` is exactly what the stream carries. NOT_FOUND for a volume that
	 * is not there. `signal` ends the read (the stream is destroyed with the signal's reason).
	 */
	readVolume(
		pool: PoolName,
		name: string,
		opts?: { signal?: AbortSignal },
	): Promise<{ bytes: number; stream: Readable }>;
	/**
	 * Writes `bytes` bytes from `source` into a volume that exists (what `uploadVolume` does with a file). The volume must be at
	 * least that large (INVALID, nothing written); a source that ends early or runs on fails the write (INVALID) and leaves the
	 * volume half written: the caller deletes it. `signal` ends the write. The bytes land at the start of the file (at `offset` when
	 * given: a copy that skips the empty parts of a disk writes the rest piece by piece) and nothing after them is cut off. A raw volume
	 * must be at least `offset + bytes` long.
	 */
	writeVolume(
		pool: PoolName,
		name: string,
		bytes: number,
		source: Readable,
		opts?: { signal?: AbortSignal; offset?: number },
	): Promise<void>;
	/**
	 * Takes a stopped machine out of libvirt without losing anything: the definition is returned (as `dumpXml` writes it), and the
	 * machine is undefined with its UEFI variables, its TPM state and its disks kept, so that `defineXml(xml, "create")` brings it
	 * back as it was. What is not defined cannot be started by neo, virsh or at boot. CONFLICT unless the machine is stopped and
	 * has no snapshots; NOT_FOUND when it is not there.
	 */
	retire(name: string): Promise<{ xml: string }>;
	/**
	 * The JSON text `qemu-img info --output=json -f <format>` prints for a file of this process. Only the mock host
	 * answers it (it holds no disk data, so there is no qemu-img to run); the real driver leaves it out and the jobs run
	 * `qemu-img` themselves, under their own limits.
	 */
	describeImage?(file: string, format: "qcow2" | "raw"): Promise<string>;
	/**
	 * A point-in-time qcow2 copy of disk `target` of a running or stopped machine (2c.6; the backups of 4.3a reuse it),
	 * written by libvirt into the scratch volume `neo-backup-<id>-<target>.qcow2` of the machine pool, so the machine's
	 * own disk chain is never touched. `id` is the job id; `scratchDir` must be the machine pool directory. A running
	 * machine's copy is crash-consistent (the guest sees it like pulling the plug: unsaved data in memory is missing, the filesystem may
	 * need a check on boot). `quiesce` is accepted but does nothing for now: libvirt 11.3's `backup-begin` has no
	 * `--quiesce`, and a `domfsfreeze` around it can hang inside libvirtd. Copies with frozen file systems return with the
	 * snapshot route (`snapshot-create-as --quiesce`; applications are consistent only with VSS writers or fsfreeze hooks). The caller moves the file out with `downloadVolume` and removes it with `deleteVolume`; when this
	 * rejects, the scratch file is already gone. `quiesced` says whether the guest was frozen for the copy (it is false
	 * until then), never what was only asked. `onBegun` is called once the copy point is fixed (libvirt's
	 * backup-begin returned; nothing for a stopped machine), before the copy finishes: what must be read at that moment
	 * (the UEFI and TPM state) is read there. When it throws, the copy is abandoned. A scratch volume that is already there is
	 * refused (CONFLICT): the copy goes into a file libvirt makes, never into one somebody wrote. `claim` is told its name first.
	 */
	backupDisk(
		name: string,
		target: string,
		opts: {
			id: string;
			quiesce: boolean;
			scratchDir: string;
			onProgress?(percent: number): void;
			onBegun?(): Promise<void>;
			signal?: AbortSignal;
			claim?: VolumeClaim;
		},
	): Promise<{
		file: string;
		format: "qcow2";
		bytes: number;
		quiesced: boolean;
	}>;
	/**
	 * The backup snapshot (no guest freeze: the copy is crash-consistent). A disk-only external snapshot of exactly
	 * `targets` of a running machine, so the base files stay frozen while the machine writes into overlays
	 * (`<disk>.neo-bk-<id>.qcow2`, named after the job `id`: the name is the whole record). The caller reads the bases
	 * with `readVolume` and ends the snapshot with `endBackupSnapshot`, which merges the overlays back. `backupSnapshotSupport`
	 * says whether the machine can have one (a reason when not, and `leftoverId` when an earlier run's layer is still in
	 * place); `beginBackupSnapshot` checks it again and answers CONFLICT with the reason.
	 */
	backupSnapshotSupport(
		name: string,
		targets: string[],
	): Promise<{ ok: true } | { ok: false; reason: string; leftoverId?: string }>;
	beginBackupSnapshot(
		name: string,
		id: string,
		targets: string[],
	): Promise<BackupSnapshot>;
	/**
	 * Merges the overlays of run `id` into their bases and deletes them. Idempotent: `"nothing"` when no disk was on a
	 * layer of this run (nothing is deleted then: a stray file is `removeBackupLayer`'s). A machine that is off is marked,
	 * started paused for the merge (no guest code runs) and destroyed again; a run that ended in the middle of that is
	 * finished by the next call. CONFLICT when a disk is not exactly this run's layer. There is no way to stop it: a merge
	 * that was started is waited for, and one that somebody else finished first counts as done (told by the running machine's
	 * disk, and the call that saw it leaves its layer file; a later call may delete it). `targets`: the disks the caller put on
	 * layers and read meanwhile; `"part"` when one of them was no longer on its layer, or somebody else's block job ran on one
	 * or merged it (what was there is merged all the same): a file may have been written into while it was read. `judged` is told that verdict before anything is merged: a caller that
	 * tries again after a failure keeps the first one. `overtaken` is told at once when another merge finished a disk first: a
	 * call that fails afterwards answers no "part" for it. `giveUp` is asked while the merged files are waited to become known to
	 * the pool (a copy runs in it): once true the wait ends, the merge stands and the files stay.
	 */
	endBackupSnapshot(
		name: string,
		id: string,
		targets?: string[],
		opts?: {
			judged?: (whole: boolean) => void;
			overtaken?: () => void;
			giveUp?: () => boolean;
		},
	): Promise<"merged" | "part" | "nothing">;
	/** Bytes the machine has written into the overlays of run `id` so far (the allocation of each layer). */
	backupOverlayBytes(name: string, id: string): Promise<number>;
	/**
	 * Every backup layer in the machine pool or named by a definition, with the machine that uses it (null when none does),
	 * and every machine a merge of was not finished for (`volume` null).
	 */
	backupOverlays(): Promise<
		{ id: string; volume: string | null; machine: string | null }[]
	>;
	/**
	 * Removes a layer no machine uses, only when libvirt says so now, no snapshot call can still be running and nothing
	 * was ever written into it: "data" (kept, something was written), "used", "busy" (libvirt works on a machine: look
	 * again later), "empty" (it could go; asked with `remove: false`) or "removed". `unread`: machines with a disk whose
	 * files cannot be followed to the end, so that nothing can say the layer is unused (kept, data or not).
	 */
	removeBackupLayer(
		volume: string,
		opts: { remove: boolean },
	): Promise<
		"data" | "used" | "busy" | "empty" | "removed" | { unread: string[] }
	>;
	updateHardware(name: string, patch: HardwarePatch): Promise<HardwareResult>;
	expandDisk(name: string, target: string, newBytes: number): Promise<void>;
	/** Makes a new qcow2 volume and attaches it (live too, for a running machine); `claim` is told its name before it is made. */
	addDisk(
		name: string,
		sizeBytes: number,
		bus: DiskBus,
		/** `pool`: where the new disk goes; `neo-vms` when left out. */
		opts?: { claim?: VolumeClaim; pool?: VmPoolName },
	): Promise<string>;
	setCdrom(
		name: string,
		target: string | null,
		image: ImageRef | null,
	): Promise<void>;
	/**
	 * The safety snapshot of auto-update (spec 3.4, the method AU0 verified): a disk-only external snapshot that libvirt keeps
	 * no record of (`--no-metadata`), taken before an upgrade. It is not one of the machine's snapshots and does not show in
	 * `snapshots()`. `safetySupport` says whether this machine can have one (one writable qcow2 disk in the machine pool,
	 * no snapshots, no managed save, a persistent definition) and, when not, why. `leftover` is set when the machine already
	 * runs on a safety overlay (an earlier run left it): that is a state to clean up, not a machine that cannot have one.
	 */
	safetySupport(
		name: string,
	): Promise<
		| { ok: true }
		| { ok: false; reason: string; leftover?: boolean; leftoverId?: string }
	>;
	/**
	 * Takes it, on a running or a stopped machine. `id` is the run id; it names the overlay file (`overlays`), which is the only
	 * thing it creates. `savedXml` is the persistent definition from before the snapshot: the caller keeps it (after the
	 * snapshot the machine's own definition names the overlay) and hands it back to `revertSafetySnapshot`.
	 */
	safetySnapshot(
		name: string,
		id: string,
		opts?: { claim?: VolumeClaim },
	): Promise<{ id: string; overlays: string[]; savedXml: string }>;
	/** Defines `savedXml` again and deletes the overlay. The machine must be stopped (CONFLICT); the caller starts it. */
	revertSafetySnapshot(
		name: string,
		id: string,
		savedXml: string,
	): Promise<void>;
	/** The upgrade is kept: merges the overlay into the disk (the machine must run: CONFLICT) and deletes the overlay. */
	releaseSafetySnapshot(name: string, id: string): Promise<void>;
	snapshots(name: string): Promise<Snapshot[]>;
	/** `claim` is told the overlay and memory files an external snapshot makes, before libvirt makes them. */
	createSnapshot(
		name: string,
		input: { snapshot: string; description: string; memory: boolean },
		opts?: { claim?: VolumeClaim },
	): Promise<Snapshot>;
	revertSnapshot(name: string, snapshot: string): Promise<void>;
	deleteSnapshot(name: string, snapshot: string): Promise<void>;
	stats(): Promise<DomainStats[]>;
	addresses(
		name: string,
	): Promise<{ ip: string; source: "agent" | "lease" | "arp" } | null>;
	agentInfo(name: string): Promise<string[] | null>;
	consoleSocket(name: string): Promise<string>;
	/** Writes the machine's screen as a PNG to `file`; `signal` ends the capture (the Assistant's Stop). */
	screenshot(
		name: string,
		file: string,
		opts?: { signal?: AbortSignal },
	): Promise<void>;
	/**
	 * Sends keys, typed text, pointer moves and scroll steps to the machine's screen (A4, spec 6) through an RFB client on
	 * its VNC unix socket: a shared session, so the owner's console stays connected. Events go out in order, about 5 ms
	 * apart; `text` is turned into key presses with the machine's keymap (`en-us`, QEMU's default, when it has none; a
	 * keymap neo does not recognise refuses `text` and single-character keys, named keys still go). Every event is checked
	 * before the first key goes out (INVALID: a character the keymap cannot type, an unknown key name). A machine that is
	 * not running is CONFLICT. The call ends when `signal` fires (what is still held down is released first).
	 */
	input(
		name: string,
		events: InputEvent[],
		opts?: { signal?: AbortSignal },
	): Promise<void>;
	/** The size of the machine's screen in pixels, from the RFB ServerInit (CONFLICT when the machine is not running). */
	screenSize(name: string): Promise<{ width: number; height: number }>;
	/**
	 * Runs a command in the guest through the guest agent (`guest-exec`, no shell unless the caller names one). Output is
	 * cut at `maxOutputBytes` per stream (`truncated`). A command still running at `timeoutMs` gives `exitCode: -1` and a
	 * message in `stderr`; it is not stopped. A command killed by a signal exits with 128 plus the signal. The guest agent
	 * not running is UNAVAILABLE, a machine that is not running CONFLICT.
	 */
	guestExec(
		name: string,
		req: GuestExecRequest,
		opts?: { signal?: AbortSignal },
	): Promise<GuestExecResult>;
	/**
	 * The bytes of a file in the guest. A file larger than `maxBytes` is INVALID (nothing is returned), a missing one
	 * NOT_FOUND.
	 */
	guestFileRead(
		name: string,
		path: string,
		maxBytes: number,
		opts?: { signal?: AbortSignal },
	): Promise<Buffer>;
	/**
	 * Writes (creates or truncates) a file in the guest, at most 16 MiB. `mode` is applied with `chmod` after the write
	 * (the agent cannot set permissions; Linux guests only). A write that fails half way leaves the partial file.
	 */
	guestFileWrite(
		name: string,
		path: string,
		data: Buffer,
		mode?: number,
		opts?: { signal?: AbortSignal },
	): Promise<void>;
	convertImage(
		src: string,
		dst: string,
		format: ExportFormat,
		onProgress?: (percent: number) => void,
		/** The format `src` is read as (always named, never guessed); default `qcow2`. */
		opts?: { sourceFormat?: "qcow2" | "raw"; signal?: AbortSignal },
	): Promise<void>;
}

/** Filled by 2a.5: what a job needs to run as a separate process. */
export interface JobSpec {
	id: string;
	argv: string[];
	env?: Record<string, string>;
	readWritePaths?: string[];
	/** The job needs no network (it works on files and talks to libvirt over a unix socket): it gets none. */
	offline?: boolean;
	/**
	 * Seconds a stop (a cancel) waits for the job to finish its undo before it is killed. systemd's own default is 90;
	 * a job that has to wait for libvirt asks for more.
	 */
	stopTimeoutSec?: number;
	/** A stop signals the job's own process only: its children must not be cut off in the middle (`KillMode=mixed`). */
	signalMainOnly?: boolean;
	/** neod's state folder is read-only too: the unit writes only into `readWritePaths` (which then name its job folder). */
	stateReadOnly?: boolean;
	/** Services the unit is ordered after: at a shutdown it is stopped before them, so its stop still has them. */
	after?: string[];
}

export interface JobSnapshot {
	id: string;
	state: "running" | "succeeded" | "failed" | "interrupted";
	progress: number | null;
	message: string;
}

export interface JobRunner {
	start(spec: JobSpec): Promise<void>;
	attach(id: string): Promise<JobSnapshot | null>;
	cancel(id: string): Promise<void>;
}

// ---- Docker (3.0, filled by 3.2; D1 to D16 of the phase 3 plan) ----

export interface ComposeProject {
	/** The compose project name (`StackName`). */
	name: string;
	/** `--project-directory` */
	directory: string;
	/** The stack's folder when it is more than `directory` (a git stack's checkout): Compose may read and write it. */
	root?: string;
	/**
	 * neod's own folders Compose may read besides the stack's folder and the files it is called with: the stack's state folder,
	 * a private folder of a check. They may lie in neod's own places; nothing a stack can write is named here.
	 */
	reads?: string[];
	/** Other folders it may read, judged like any path a stack names: the stack's folder, for a check that runs elsewhere. */
	also?: string[];
	/** `-f` files, in order (the user's file first, neo's override last). */
	files: string[];
	/** `--env-file` files, in order (later files win). */
	envFiles: string[];
}

/** The JSON of `docker compose config --format json`, typed loosely. */
export interface ComposeModel {
	name?: string;
	services: Record<string, Record<string, unknown>>;
	networks?: Record<string, unknown>;
	volumes?: Record<string, unknown>;
	configs?: Record<string, unknown>;
	secrets?: Record<string, unknown>;
}

/** A bind or named volume of a container: the folder of the host it is, where the container sees it, whether it may write. */
export interface ContainerMount {
	type: "bind" | "volume";
	/** The folder of the host (a named volume: its `_data` folder under the Docker root). */
	source: string;
	target: string;
	rw: boolean;
	/** The name of a named volume. */
	volume: string | null;
}

/**
 * What `docker inspect` says about the privileges of a container (`HostConfig`, `Config.User`): what a shell in it could do to the
 * host. Empty strings and lists are Docker's defaults.
 */
export interface ContainerSecurity {
	privileged: boolean;
	/** `CapAdd`: capabilities added to Docker's default set. */
	capAdd: string[];
	/** `NetworkMode`: `host`, `container:<id>`, `none`, `default` or the name of a network. */
	networkMode: string;
	/** `PidMode`, `IpcMode`, `UTSMode`, `UsernsMode`: `host` shares the host's namespace. */
	pidMode: string;
	ipcMode: string;
	utsMode: string;
	usernsMode: string;
	/** `Devices`: the host devices (`PathOnHost`) the container may use. */
	devices: string[];
	/** `SecurityOpt`: `seccomp=unconfined`, `apparmor=unconfined`, `label=disable` and the like. */
	securityOpt: string[];
	/** `Config.User` as it was given (empty: root). */
	user: string;
}

/** The shared `Container` without live stats, plus the raw labels. */
export type ContainerRecord = Omit<Container, "cpuPercent" | "memoryBytes"> & {
	/** Started with `--rm`: Docker removes it when it stops. */
	autoRemove?: boolean;
	labels: Record<string, string>;
	/** What `docker inspect` lists under `Mounts` (binds and named volumes). Absent when the driver cannot tell. */
	mounts?: ContainerMount[];
	/** The types of mounts `docker inspect` lists that are neither a bind nor a volume with a source (and no tmpfs): not resolvable, so judged as risky. */
	unresolvedMounts?: string[];
	/** The privileges of the container as `docker inspect` lists them. Absent when the driver cannot tell (judged as risky). */
	security?: ContainerSecurity;
	/** The id of the image the container was created from (`Image` of `docker inspect`): a moved tag does not change it. */
	imageId: string;
};

/** What `buildImage` builds: a folder, the Dockerfile in it, the tags to put on the image and the plain build arguments. */
export interface ImageBuildSpec {
	/** Absolute path of the build context. */
	context: string;
	/** Relative to the context, no `..`. */
	dockerfile: string;
	/** Each `local/<name>:<tag>`. */
	tags: string[];
	buildArgs: Record<string, string>;
	/** `--label key=value` of the image. */
	labels?: Record<string, string>;
	/** The context is a folder of neod's own release (a worker image), not one the owner can write. */
	release?: true;
}

export interface ContainerStats {
	id: string;
	cpuPercent: number;
	memoryBytes: number;
	memoryLimitBytes: number;
	/** Bytes ever received and sent over the container's networks (`NetIO`), and read and written to disk (`BlockIO`). */
	netRxBytes?: number;
	netTxBytes?: number;
	blockReadBytes?: number;
	blockWriteBytes?: number;
	/** UTC epoch ms */
	at: number;
}

export interface ImageRecord {
	id: string;
	repoTags: string[];
	repoDigests: string[];
	sizeBytes: number;
	createdAt: number | null;
	/** The labels of the image's config (`docker image inspect`); absent when a driver does not say. */
	labels?: Record<string, string>;
}

export interface VolumeRecord {
	name: string;
	driver: string;
	labels: Record<string, string>;
	mountpoint: string;
	options: Record<string, string>;
	createdAt: number | null;
}

export interface NetworkRecord {
	id: string;
	name: string;
	driver: string;
	internal: boolean;
	subnets: { subnet: string; gateway: string | null }[];
	labels: Record<string, string>;
	containers: { id: string; ipv4: string | null }[];
}

export interface NetworkSpec {
	name: string;
	subnet?: string;
	gateway?: string;
	internal: boolean;
	bridgeName?: string;
	labels: Record<string, string>;
}

export interface VolumeSpec {
	name: string;
	driver: "local";
	options: Record<string, string>;
	labels: Record<string, string>;
}

export type DockerEvent =
	| {
			type: "container" | "network" | "volume" | "image";
			action: string;
			id: string;
			name: string | null;
			project: string | null;
			/** UTC epoch ms */
			at: number;
	  }
	| { type: "resync" };

export interface RegistryAuth {
	host: string;
	username: string;
	password: string;
}

export interface DockerInfo {
	serverVersion: string;
	composeVersion: string;
	firewallBackend: string | null;
	rootDir: string;
	storageDriver: string;
	available: boolean;
}

/** What the `build` sections of a model need of this machine (see `WallGrant`). */
export type ComposeBuilds = Pick<WallGrant, "read" | "write" | "make" | "list">;

export interface ComposeRunner {
	/**
	 * The sentence for what a build of this `up` would read or write and the limit on Compose would keep closed; null when
	 * there is none, or no limit is set. The builder sends such a folder as empty and says nothing.
	 */
	closedBuildInput(
		p: ComposeProject,
		builds: ComposeBuilds,
		opts?: { signal?: AbortSignal },
	): Promise<NeoError | null>;
	config(
		p: ComposeProject,
		opts: { interpolate: boolean },
	): Promise<{ model: ComposeModel; warnings: string[] }>;
	/**
	 * The merged model of the project's files as YAML, to be shown: variables stay `${VAR}` and nothing is read from the
	 * env files (`--no-interpolate --no-env-resolution`, Compose 2.35 or newer; an older one makes the call fail).
	 */
	mergedText(p: ComposeProject): Promise<string>;
	up(
		p: ComposeProject,
		opts: {
			pull: "missing" | "always" | "never";
			build: boolean;
			wait: boolean;
			waitTimeoutS: number;
			services?: string[];
			/** Outside the stack's folder, what the `build` sections of the model name: Compose may open it for this `up`. */
			builds?: ComposeBuilds;
			/** A missing image is not built: the start then fails on it (`--no-build`). */
			noBuild?: boolean;
			/** Every container is made anew and none is started (`--no-start --force-recreate`). It waits for nothing. */
			noStart?: boolean;
			/**
			 * What `up` does before it starts anything, and no more (`--no-start`): a container that is as the model says stays as it is,
			 * running or not, and one that is too many goes. It waits for nothing.
			 */
			createOnly?: boolean;
			/** With `services`: those alone, not also the ones they depend on (`--no-deps`). */
			noDeps?: boolean;
			/** Every container is made anew, also one that is as the model says (its layers are gone). Anonymous volumes go over. */
			recreate?: boolean;
			onLine(line: string): void;
			signal?: AbortSignal;
		},
	): Promise<void>;
	down(
		p: ComposeProject,
		opts: {
			volumes: boolean;
			onLine(line: string): void;
			signal?: AbortSignal;
		},
	): Promise<void>;
	action(
		p: ComposeProject,
		verb: "restart" | "stop" | "start" | "pause" | "unpause",
		opts: { services?: string[]; onLine(line: string): void },
	): Promise<void>;
	pull(
		p: ComposeProject,
		opts: {
			onLine(line: string): void;
			signal?: AbortSignal;
			/** Registry logins for this pull; written to a private DOCKER_CONFIG for the call only. */
			auth?: RegistryAuth[];
			/** Only these services (default: all of them). */
			services?: string[];
		},
	): Promise<void>;
	ps(p: ComposeProject): Promise<ContainerRecord[]>;
	images(
		p: ComposeProject,
	): Promise<{ service: string; image: string; digest: string | null }[]>;
	/** The command as the owner can run it without neo (shell-quoted). */
	commandLine(p: ComposeProject, verb: string): string;
}

/** What root in a confined container may be allowed about files: read and write any, give them their owner, rights and attributes. */
export type FileRight =
	| "CHOWN"
	| "DAC_OVERRIDE"
	| "DAC_READ_SEARCH"
	| "FOWNER"
	| "FSETID"
	| "SETFCAP";

export interface RunOnceSpec {
	image: string;
	args: string[];
	mounts: {
		source: string;
		target: string;
		readOnly: boolean;
		type: "volume" | "bind";
	}[];
	env?: Record<string, string>;
	envFile?: string;
	user?: string;
	/** Replaces the image's entrypoint (a program name or absolute path, no arguments: those are `args`). */
	entrypoint?: string;
	network: "none" | "bridge";
	labels: Record<string, string>;
	/**
	 * The container's name. A killed `docker run` client leaves its container running, so a named run that is aborted or
	 * times out has the container removed by this name (and removed again 2 s later, for a kill that came while it started).
	 */
	name?: string;
	/**
	 * Seconds a named run that was aborted gives the container to end (`docker stop -t`) when its client does not return by itself
	 * (default 15). A program that commits its work on SIGTERM and needs longer says so.
	 */
	stopGraceSec?: number;
	/** Host device paths under /dev, each mapped to the same path inside (`--device <p>:<p>`). */
	devices?: string[];
	/** Extra groups, numeric gids only (`--group-add`). */
	groupAdd?: string[];
	/** CPU weight, an integer from 2 to 262144 (`--cpu-shares`). */
	cpuShares?: number;
	/**
	 * For a program that handles secrets or talks to the internet: read-only root, no capabilities, no new privileges, no
	 * Docker log, hard limits, and bind mounts without what is mounted below them.
	 */
	confined?: {
		memoryMiB: number;
		pids: number;
		cpus: number;
		/** The rights a program needs that copies files of other owners. Nothing else can be given. */
		rights?: readonly FileRight[];
	};
	/** An existing network of another container to join instead of `network`. */
	joinNetwork?: string;
	onLine(line: string): void;
	signal?: AbortSignal;
}

/** `RunOnceSpec` without the line callback and the abort signal (the caller owns the stream and `kill()`); the name is required. */
export type RunOnceStreamSpec = Omit<RunOnceSpec, "onLine" | "signal"> & {
	name: string;
	/** `docker run -i`: the child's `stdin` is a pipe the caller writes to (and ends, which is the container's EOF). */
	stdin?: boolean;
};

/** What `DockerDriver.exec` runs: an argv (never a shell line, the caller wraps `sh -c`) in a running container. */
export interface ExecSpec {
	/** A container id (12 to 64 hex digits), as for the other container calls. */
	container: string;
	argv: string[];
	/** Absolute path inside the container (`docker exec --workdir`). */
	workdir?: string;
	/** The command is killed this long after it started. */
	timeoutMs: number;
	/** Per stream: what comes after is read and dropped. */
	maxBytes: number;
}

export interface ExecResult {
	/** The exit code; null when the command was killed at the timeout and no code could be read. */
	code: number | null;
	stdout: string;
	stderr: string;
	truncated: { stdout: boolean; stderr: boolean };
	timedOut: boolean;
}

/**
 * What `DockerDriver.execStream` runs: an argv in a running container with the streams handed over, for output or input too large
 * to hold (a database dump). Nothing of the command is interpreted by neo: the argv is a program and its arguments, and anything a
 * program needs that must stay secret is read by it from the container's own environment.
 */
export interface ExecStreamSpec {
	/** A container id (12 to 64 hex digits). */
	container: string;
	argv: string[];
	/** Fed to the command's standard input (`docker exec -i`); without it the command gets no input. */
	stdin?: NodeJS.ReadableStream;
	/** Receives the command's standard output; without it the output is dropped. */
	stdout?: NodeJS.WritableStream;
	/** Ends the call: the `docker exec` client is stopped. */
	signal?: AbortSignal;
	/** The last this many bytes of standard error are returned (default 8 KiB). */
	stderrMaxBytes?: number;
}

/** A program under a pseudo-terminal, as node-pty gives it: a shell in a container, on this host or on another box. */
export type ShellPty = Pick<
	IPty,
	"onData" | "onExit" | "write" | "resize" | "pause" | "resume" | "kill"
>;

/** See `DockerDriver.follow`. */
export interface DockerFollow {
	/** Whether a start of this container was told since. */
	started(id: string): boolean;
	/**
	 * Waits until the removal of each of these was told. Docker tells things in their order, so every start of them was told by then as well.
	 * false: it was not told in time, or Docker stopped telling or never began (its own restart does that). `started` then also knows the
	 * starts that Docker still remembers, but that it knows none does not say that there was none.
	 */
	toldRemoved(ids: string[]): Promise<boolean>;
	stop(): void;
}

/** The only way neo talks to Docker (D1):the `docker` and `docker compose` CLIs, never the Engine socket. */
export interface DockerDriver {
	info(): Promise<DockerInfo>;
	/** Whether Compose and builds are limited here (docker/wall.ts). A driver that runs no Docker of its own has none. */
	wall?(): Promise<WallState>;
	containers(filter?: {
		project?: string;
		all?: boolean;
		/**
		 * For a list that is only shown: one container that cannot be inspected then comes with what `docker ps` knows of it
		 * (no mounts, privileges, ports or networks) instead of failing the whole list. Never for a decision about volumes,
		 * folders or privileges.
		 */
		partial?: boolean;
	}): Promise<ContainerRecord[]>;
	container(id: string): Promise<ContainerRecord | null>;
	containerAction(
		id: string,
		action: "start" | "stop" | "restart" | "kill" | "remove",
	): Promise<void>;
	stats(): Promise<ContainerStats[]>;
	images(): Promise<ImageRecord[]>;
	pullImage(
		ref: string,
		opts: {
			auth?: RegistryAuth;
			onLine?(line: string): void;
			signal?: AbortSignal;
		},
	): Promise<{ digest: string | null }>;
	removeImage(id: string): Promise<void>;
	/**
	 * `docker build` with BuildKit over a folder, the default network and no entitlements (never privileged, no `--network`,
	 * `--allow`, `--secret` or `--ssh`). Every tag is `local/<name>:<tag>`. Resolves the id of the built image.
	 */
	buildImage(
		spec: ImageBuildSpec,
		opts: { onLine?(line: string): void; signal?: AbortSignal },
	): Promise<{ imageId: string }>;
	/** `docker tag`: both refs are `local/` refs; an existing target tag moves. */
	tagImage(source: string, target: string): Promise<void>;
	/** Drops one `local/` tag (`docker image rm <ref>`); the image goes with its last tag, unless a container uses it. */
	removeImageTag(ref: string): Promise<void>;
	/**
	 * Dangling images, or (`all`) every unused one. Never a worker image (the iCloud or the Takeout worker: label `neo.icloud.tag` or `neo.takeout.tag`, kept for the releases
	 * that run it), and never an image whose ID is in `keep` (the workers that an installed release names, labelled or not).
	 * With `only`, none that is not in it: it narrows what goes and lifts no rule (an empty list removes nothing).
	 */
	pruneImages(opts: {
		all: boolean;
		keep?: readonly string[];
		only?: readonly string[];
	}): Promise<{ reclaimedBytes: number; removed: string[] }>;
	volumes(): Promise<VolumeRecord[]>;
	volumeSizes(): Promise<Record<string, number>>;
	createVolume(spec: VolumeSpec): Promise<void>;
	removeVolume(name: string): Promise<void>;
	networks(): Promise<NetworkRecord[]>;
	createNetwork(spec: NetworkSpec): Promise<void>;
	removeNetwork(name: string): Promise<void>;
	/**
	 * What Docker still knows of what happened to the containers of a Compose project since then (UTC epoch ms), those that are gone
	 * included. It keeps the last few hundred events, and none from before its own start.
	 */
	containerEvents?(
		project: string,
		since: number,
	): Promise<{ action: string; id: string }[]>;
	/**
	 * Listens to what Docker does with containers from now on. Docker's own list of the past is not enough for that: it holds 256 events of
	 * any kind, and a few health checks fill it in seconds.
	 */
	follow?(): Promise<DockerFollow>;
	/** A hint stream (D10): every view re-reads after an event. Returns the unsubscribe function. */
	watch(listener: (e: DockerEvent) => void): () => void;
	logs(
		ids: string[],
		opts: { tail: number; since?: number; follow: boolean },
		onLine: (l: {
			container: string;
			stream: "stdout" | "stderr";
			at: number;
			text: string;
		}) => void,
	): {
		stop(): void;
		done: Promise<void>;
		/**
		 * A driver of another box only: settles when the box has answered that its logs follow, and rejects (as `done` does)
		 * when it did not. This server's own Docker is just there, so its driver has no such thing.
		 */
		started?: Promise<void>;
	};
	runOnce(spec: RunOnceSpec): Promise<{ code: number }>;
	/**
	 * `runOnce` for a container whose stdout is DATA (the bytes of a file restic dumps): the caller reads `stdout` as a stream, so it
	 * can pause it (a slow download) and gets no line splitting. `stderr` carries the program's messages; `onExit` the exit code
	 * (null when the client was killed). `kill()` stops the client and removes the container by its (required) name. Nothing is
	 * awaited here. The same checks as `runOnce`.
	 */
	runOnceStream(spec: RunOnceStreamSpec): ReturnType<SpawnStream>;
	/**
	 * `docker exec` without a tty in a running container. A container that does not exist is NOT_FOUND, one that is not
	 * running CONFLICT. Each stream keeps its first `maxBytes`; the rest is read and dropped (`truncated`).
	 *
	 * The timeout: the real driver starts the command with `setsid` inside the container when the image has it (busybox and
	 * util-linux do) and kills its whole process group at the timeout (exit 137, `timedOut: true`), so what the command started
	 * ends with it. An image without `setsid` runs it under `timeout -s KILL` when there is one (which kills only the command
	 * itself on busybox); an image with neither has the `docker exec` client killed 3 s after the timeout instead, and the command
	 * may keep running inside (`timedOut: true`, `code: null`).
	 */
	exec(spec: ExecSpec): Promise<ExecResult>;
	/**
	 * `docker exec` with streams (see `ExecStreamSpec`): standard output goes to `spec.stdout` as it comes, `spec.stdin` is piped in.
	 * Resolves the command's exit code (null when the client was stopped by the signal) and the tail of its standard error once
	 * both streams have ended. A container that does not exist is NOT_FOUND, one that is not running CONFLICT.
	 */
	execStream(
		spec: ExecStreamSpec,
	): Promise<{ code: number | null; stderr: string }>;
	/**
	 * Starts a throwaway container that lists or reads ONE path of a volume, read only (docs: files-v2 as built). stdout is the
	 * script's protocol (volume-read.ts), stderr is the CLI's; `kill` also removes the container. Nothing is awaited here: the
	 * caller reads the streams and watches `onExit`.
	 */
	readVolume(spec: VolumeReadSpec): ReturnType<SpawnStream>;
	/** Removes the throwaway containers of volume reads that a stopped neo left behind (by their label); how many. */
	removeVolumeReaders(): Promise<number>;
	/**
	 * Removes the containers (stopped or running) that carry the TV-versions label; how many. The label is a fixed literal. With
	 * `jobId` only the containers of that neo job (label `dev.neo.job`), never those of a concurrent scan, move or delete.
	 */
	removeLabelled(label: "dev.neo.media=1", jobId?: string): Promise<number>;
	diskUsage(): Promise<{
		imagesBytes: number;
		containersBytes: number;
		volumesBytes: number;
		buildCacheBytes: number;
	}>;
	compose: ComposeRunner;
}

export interface RealDockerOptions {
	exec?: HostExec;
	spawn?: SpawnStream;
	/** `DOCKER_CONFIG` of every child (default `/var/lib/neo/docker`, D2). */
	dockerConfigDir?: string;
	/** `HOME` of every child (default `/var/lib/neo`, D2). */
	home?: string;
	/** Where a call's temporary folders are made: registry credentials, a build's `TMPDIR` (default the OS temp dir). */
	tmpDir?: string;
	/** Limit what Compose and builds may open. Default "on": a caller that says nothing is limited, not open. */
	wall?: WallMode;
	/** How paths are looked at for that limit (default: this file system). */
	wallPaths?: WallPaths;
	/** Where the stacks and their state are kept (`NEO_STACKS_ROOT`, `NEO_STACKS_STATE`), for what that limit never gives. */
	wallRoots?: { stacks?: string; state?: string };
	/** How long one look at a path may take for that limit (default 5 s). */
	wallAnswerMs?: number;
	/** How long an aborted `runOnce` waits before it removes a container again that was not there yet (default 2000 ms). */
	removeRetryMs?: number;
	/**
	 * How long a named `runOnce` whose docker client has not returned after an abort waits before it stops the container itself
	 * (`docker stop -t 15`, then `rm -f`): a program that ignores SIGTERM would otherwise keep its caller waiting (default 15000 ms).
	 */
	reapAfterMs?: number;
}

/**
 * Read-only view of the host's Tailscale daemon (1b.1). neo never logs in, never changes the tailnet and never grants
 * itself an operator role: the owner runs `sudo tailscale up` once. The one thing neo changes is the list of routes the
 * host advertises, and that goes through the root helper (`tailscale.routes.set`), not through this driver.
 */
export interface TailscaleDriver {
	/** Never throws for a daemon that is logged out, stopped or not installed: those are answers. */
	status(): Promise<TailscaleStatus>;
}

/**
 * neo-helper (4.1m): the root daemon with a fixed list of read operations (`HELPER_OPS` in @neo/shared). A helper that
 * is not running is UNAVAILABLE, never a crash.
 */
export interface HelperClient {
	available(): Promise<boolean>;
	call<O extends HelperOp>(
		op: O,
		args: HelperArgs<O>,
		opts?: HelperCallOptions<O>,
	): Promise<HelperResult<O>>;
}

export interface HelperCallOptions<O extends HelperOp = HelperOp> {
	/**
	 * Ends a long operation (`disk.scan`) early: the client sends a `stop` line and the operation answers with what it has.
	 * An operation that cannot be stopped ignores it.
	 */
	signal?: AbortSignal;
	/**
	 * An operation that reports progress (`disk.scan`) calls this with each report, at most once per `HELPER_PROGRESS_MIN_INTERVAL_MS`.
	 * A function that throws is ignored. An operation that reports nothing never calls it.
	 */
	onProgress?: (progress: HelperProgress<O>) => void;
}

/**
 * Caddy's admin API over its unix socket (1b.2b). The only way neo changes the gateway: the whole configuration is
 * loaded at once (`POST /load`), never patched.
 */
export interface CaddyAdmin {
	/** Caddy answers; `version` is `unknown` when the binary's version cannot be read. UNAVAILABLE when Caddy is down. */
	ping(): Promise<{ version: string }>;
	/**
	 * Loads a configuration. Caddy ignores a `/load` whose text equals the running one, so `force` asks for a reload
	 * anyway (a changed file behind a `{file.*}` placeholder, a certificate to renew).
	 */
	load(config: object, opts?: { force?: boolean }): Promise<void>;
	/** The running configuration (`GET /config/`). */
	config(): Promise<object>;
	/**
	 * The upstreams Caddy knows and the requests in flight at each, open websockets and streams included
	 * (`GET /reverse_proxy/upstreams`). `address` is the upstream's `dial`.
	 */
	upstreams(): Promise<CaddyUpstream[]>;
}

export interface CaddyUpstream {
	address: string;
	requests: number;
}

export interface RealCaddyOptions {
	/** `NEO_CADDY_SOCKET`. Default `/run/neo-caddy/admin.sock`. */
	socket?: string;
	/** The binary whose `version` is shown. Default `/opt/neo/caddy/caddy`. */
	bin?: string;
	exec?: HostExec;
	timeoutMs?: number;
}

/**
 * Starts, stops and restarts the gateway's units through systemd; allowed for the neo user by one polkit rule
 * (install/polkit/51-neo-gateway.rules), which names the same list as `GATEWAY_UNITS`.
 */
export interface UnitControl {
	start(unit: NeoUnit): Promise<void>;
	stop(unit: NeoUnit): Promise<void>;
	restart(unit: NeoUnit): Promise<void>;
	isActive(unit: NeoUnit): Promise<boolean>;
}

export interface RealUnitsOptions {
	exec?: HostExec;
	/** Default `/usr/bin/systemctl`. */
	systemctl?: string;
}

/** What `timedatectl show` says. */
export interface HostTimeStatus {
	zone: string;
	ntp: { supported: boolean; enabled: boolean; synchronized: boolean };
}

/** The clock, the time zone and the name of this host, read without root (Settings > Date, time & name). */
export interface HostTime {
	status(): Promise<HostTimeStatus>;
	/** `timedatectl list-timezones`. */
	zones(): Promise<string[]>;
	/** The static host name (`/etc/hostname`). */
	hostName(): Promise<string>;
	/**
	 * A rename that stopped before its end, or null: the name it was on its way to, and the one before it where that is a
	 * host name (a rename to it takes the change back).
	 */
	unfinishedRename(): Promise<{ to: string; was: string | null } | null>;
	/** Whether cloud-init writes `/etc/hosts` at every start, which would undo a new name. */
	cloudInit(): Promise<boolean>;
	/**
	 * What this neod process started with, and which process it is. A new zone or name takes effect in neod only after a
	 * restart, which a new `id` shows.
	 */
	running(): { id: string; zone: string; hostName: string };
}

/** The addresses the gateway and the private DNS listen on. */
export interface HostAddresses {
	/** IPv4 of `br0`, else of the default route's interface. */
	lan(): Promise<string | null>;
	/** The network of that address (`192.168.1.0/24`), for the `lan` route access. */
	lanCidr(): Promise<string | null>;
	/** The Tailscale IPv4 while the daemon runs. */
	tailscale(): Promise<string | null>;
	/**
	 * The IPv4 networks of the host's interfaces (not loopback, not the tailnet's `tailscale*`), by interface name:
	 * `br0`, `virbr0`, `docker0`, the LAN. Used to tell the owner which subnet routes overlap a local network.
	 */
	localNetworks(): Promise<Array<{ name: string; cidr: string }>>;
	/** IPv4 of the default route's gateway (the router), null when there is none. */
	router(): Promise<string | null>;
	/** The nameservers of the host (`/etc/resolv.conf`), in order, as written there. */
	resolvers(): Promise<string[]>;
}

export interface RealHelperOptions {
	/** `NEO_HELPER_SOCKET`. Default `/run/neo-helper/helper.sock`. */
	socket?: string;
	/** Per call. Default: the operation's own timer plus 5 s (35 s without one). */
	timeoutMs?: number;
	/** How long a call whose signal was aborted waits for the helper's answer after the `stop` line. Default 45 s. */
	stopGraceMs?: number;
	/** Progress lines closer together than this are dropped. Default `HELPER_PROGRESS_MIN_INTERVAL_MS`. */
	progressMinIntervalMs?: number;
	/** The clock of the progress interval (tests). */
	now?: () => number;
	/** The transport (tests reach a socket inside a container through it). Default: a unix socket connection. */
	connect?: () => Duplex;
}

export interface RealTailscaleOptions {
	/** The `tailscale` CLI (`NEO_TAILSCALE_BIN`). Default `/usr/bin/tailscale`. */
	bin?: string;
	exec?: HostExec;
}

/** Which of the Network tab's sources an input is: conntrack events, or the capture of DNS, ClientHello, ARP and ND packets. */
export type FlowStreamKind = "ct" | "pcap";

/**
 * Where the parser child reads its streams from. The real one connects to the sockets of the capture units; the mock host has
 * a scripted one (always; `NEO_MOCK_FLOWS=e2e` picks the richer scenario of the e2e specs) that writes the same text and pcap bytes, so the same parsers run on it.
 */
export interface FlowSource {
	/** A live stream: conntrack event lines (the lost-events warning included), or a pcap stream. Ends when the source goes. */
	connect(kind: FlowStreamKind): Readable;
	/** One dump of the conntrack table as text lines. */
	dump(): Promise<Readable>;
}

export interface NetflowsDriver {
	/** The scripted source of the mock host, or null on the real host (the parser child connects to the units' sockets itself). */
	scripted: FlowSource | null;
}

export interface HostDrivers {
	metrics: MetricsDriver;
	/** cgroup v2 scopes and system facts for the Activity app. */
	activity: ActivityDriver;
	/** Per-thread CPU, temperature, GPU, memory, disk, NFS and TCP counters for the Hardware tab. */
	hardware: HardwareDriver;
	terminal: TerminalDriver;
	vm: VmDriver;
	/** This server's own Docker. */
	docker: DockerDriver;
	/** `docker` and the Docker of the other boxes: only what shows or operates containers, images, volumes and networks uses it. */
	dockers: BoxedDocker;
	tailscale: TailscaleDriver;
	helper: HelperClient;
	caddy: CaddyAdmin;
	units: UnitControl;
	addresses: HostAddresses;
	/** The clock, the zone and the name. Both hosts have it. */
	time?: HostTime;
	/** Answers the `qemu-img` calls of a job. Only the mock host has it: on the real one the job starts the program, with its limits. */
	qemuImg?: (args: readonly string[]) => Promise<string>;
	/** The Network tab's capture source. */
	netflows: NetflowsDriver;
	/** The Network app's LAN devices: ARP and route tables, interfaces, UDP (sweep, Wake-on-LAN, name queries). */
	lan: LanDriver;
	/** The Assistant's host shell. Only the real host with a login user and an ssh identity has one. */
	shell?: HostShell;
	/** Other servers over SSH (B6): the host's ssh, ssh-keyscan and rsync, or a fake server in the mock host. */
	remote?: RemoteServerDriver;
	/** The saved ssh servers: the host's ssh, or the pretend computers of the mock host. */
	sshServers?: SshServerDriver;
	/** What this computer says about itself for Settings > Power & services: its start, its units, what root is doing. No root. */
	opsFacts?: () => Promise<OpsFacts>;
}
