import type { Readable, Writable } from "node:stream";

// Other servers over SSH (B6): the port the server side talks to. The real driver runs the host's `ssh`, `ssh-keyscan` and `rsync`;
// the mock driver keeps a fake server in a temporary folder. Every call gets the connection (`RemoteConn`) with the key material in
// it; nothing is kept between calls, and the key lives in a private temporary file only while one call runs.

export type RemoteErrorKind =
	/** Cannot connect (down, refused, no route, name not found, timeout). */
	| "unreachable"
	/** The server refused the key. */
	| "auth"
	/** The server's host key is not the stored one: ssh refused to go on. */
	| "host-key-changed"
	/** No host key is stored (nothing to check the server against). */
	| "host-key-unknown"
	/** Any other failure of a command on the server. */
	| "failed";

/** Saved servers with a jump host: which hop a failure belongs to. `from-jump`: the jump answered, the server behind it did not. */
export type RemoteHop = "jump" | "from-jump" | "dest";

export class RemoteError extends Error {
	constructor(
		readonly kind: RemoteErrorKind,
		message: string,
		readonly hop?: RemoteHop,
	) {
		super(message);
		this.name = "RemoteError";
	}
}

export interface RemoteConn {
	address: string;
	port: number;
	user: string;
	/** The trusted host key as a known_hosts key (`ssh-ed25519 AAAA…`); null: only a host key lookup works. */
	hostKey: string | null;
	/** neo's private key (OpenSSH format). Never logged, never in an argument; written to a 0600 file for the length of a call. */
	privateKey: string;
}

export interface RemoteHostKey {
	type: string;
	/** `type base64`, as a known_hosts line holds it after the host. */
	key: string;
	fingerprint: string;
}

export interface RemoteRights {
	rsync: boolean;
	docker: boolean;
	dockerSudo: boolean;
	root: boolean;
	sudo: boolean;
}

export interface RemoteFacts {
	system: string | null;
	rights: RemoteRights;
}

export interface RemoteListing {
	path: string;
	parent: string | null;
	folders: { name: string; path: string; readable: boolean }[];
	truncated: boolean;
}

/** One file system of a server: where it is mounted and its sizes in bytes (numbers only; read from `df`). */
export interface RemoteDisk {
	mount: string;
	totalBytes: number;
	usedBytes: number;
	freeBytes: number;
}

/** Where a container has a volume: the compose service (null for a container Compose did not start) and the path inside it. */
export interface RemoteVolumeMount {
	service: string | null;
	path: string;
}

/** A volume on the server: its name, its mount point there and where the containers have it (absent when docker did not say). */
export interface RemoteVolume {
	name: string;
	mountpoint: string | null;
	mounts?: RemoteVolumeMount[];
}

export interface RemoteContainer {
	id: string;
	/** The container's name (without the leading slash), when it is one Docker would take. */
	name: string | null;
	service: string | null;
	image: string | null;
	running: boolean;
	/** The ports the image exposes (`5432/tcp`). */
	ports: string[];
	/** The names (never the values) of the container's environment variables. */
	envKeys: string[];
	/** True when docker could not inspect the container: only what `docker ps` says is here (no ports, environment or mounts). */
	partial?: true;
}

export interface RemoteProject {
	project: string;
	workingDir: string | null;
	containers: RemoteContainer[];
	/** Named and unnamed volumes with their mount point on the server. */
	volumes: RemoteVolume[];
	/** Bind mounts, with the service whose container has it. */
	bindMounts: { source: string; service: string | null }[];
	/** Coolify's names, from the first container whose Coolify labels are all valid; null when Coolify did not deploy it. */
	coolify: { resource: string; project: string; environment: string } | null;
}

/** A container that Compose did not start (`docker run`). Containers whose name Docker would not take are not listed. */
export interface RemoteStandalone {
	id: string;
	name: string;
	image: string | null;
	running: boolean;
	ports: string[];
	envKeys: string[];
	/** Named and unnamed volumes with their mount point on the server. */
	volumes: RemoteVolume[];
	bindMounts: { source: string }[];
	coolify: { resource: string; project: string; environment: string } | null;
	/** True when docker could not inspect the container: only what `docker ps` says is here (no ports, environment or mounts). */
	partial?: true;
}

export interface RemoteExecOptions {
	/** Piped to the command's standard input. */
	stdin?: Readable;
	/** Receives the command's standard output (not ended by the driver). */
	stdout?: Writable;
	signal: AbortSignal;
	stderrMaxBytes?: number;
}

export interface RemoteExecResult {
	/** Null when the signal ended the call. */
	code: number | null;
	stderr: string;
}

export interface RemotePullSpec {
	/** Absolute paths on the server; each lands below `dest` at its own path (`/data/x` is `<dest>/data/x`). */
	paths: string[];
	/** rsync exclude patterns. */
	excludes: string[];
	/** The local folder that receives them. Files left over from earlier pulls that are no longer on the server are removed. */
	dest: string;
	/** Read as root on the server (`sudo -n rsync`). */
	elevate: boolean;
	/** Changes nothing: rsync only works out what it would copy and prints its statistics (`Total file size: N bytes`). */
	dryRun?: boolean;
}

export interface RemotePushSpec {
	/** A local file or folder. */
	source: string;
	isDir: boolean;
	/** The absolute path it becomes on the server (made; the parent must exist). */
	target: string;
	/** Write as root on the server (`sudo -n rsync`): the owners of the files are kept. */
	elevate: boolean;
}

export interface RemoteTransferIo {
	onLine(line: string): void;
	signal: AbortSignal;
}

/** The server side of "other servers over SSH". */
export interface RemoteServerDriver {
	/** Whether this host has an `rsync` that is new enough (`RSYNC_MIN_VERSION`, the optional installer part). */
	localRsync(): Promise<boolean>;
	/** The host keys the server offers. Throws `RemoteError("unreachable")`. */
	scanHostKeys(
		address: string,
		port: number,
		signal?: AbortSignal,
	): Promise<RemoteHostKey[]>;
	/** Logs in with the key and looks at the server. Throws `RemoteError` (unreachable, auth, host-key-*). */
	test(conn: RemoteConn, signal?: AbortSignal): Promise<RemoteFacts>;
	/** The folders below `path` (the user's home when null). */
	browse(
		conn: RemoteConn,
		path: string | null,
		signal?: AbortSignal,
	): Promise<RemoteListing>;
	/**
	 * The file systems that hold `paths` (the SSH user's home when none): one read-only `df`. A path that does not exist is
	 * skipped. Throws `RemoteError("failed")` when `df` does not run or a path is not absolute.
	 */
	disks(
		conn: RemoteConn,
		paths: readonly string[],
		signal?: AbortSignal,
	): Promise<RemoteDisk[]>;
	/**
	 * Which of `paths` (absolute, plain) are folders on the server: one read-only `test -d` each, as the SSH user and then, when
	 * `sudo`, as root. A path that is not there is left out. Throws `RemoteError("failed")` when a path is not a plain absolute one.
	 */
	directories(
		conn: RemoteConn,
		paths: readonly string[],
		sudo: boolean,
		signal?: AbortSignal,
	): Promise<string[]>;
	/** The compose projects of the server (with sudo when `dockerSudo`). */
	projects(
		conn: RemoteConn,
		dockerSudo: boolean,
		signal?: AbortSignal,
	): Promise<RemoteProject[]>;
	/** The containers of the server that Compose did not start (with sudo when `dockerSudo`). */
	standalone(
		conn: RemoteConn,
		dockerSudo: boolean,
		signal?: AbortSignal,
	): Promise<RemoteStandalone[]>;
	/** `docker stop|start <name>` of one container; throws `RemoteError("failed")` (also when there is no such container). */
	container(
		conn: RemoteConn,
		spec: { name: string; action: "stop" | "start"; sudo: boolean },
		signal: AbortSignal,
	): Promise<void>;
	/** One line as the SSH user (`sh -c`); resolves with the exit code (null when ended) and the tail of its output. */
	command(
		conn: RemoteConn,
		line: string,
		signal: AbortSignal,
	): Promise<{ code: number | null; output: string }>;
	/** `docker compose -p <project> stop|start [services]` (all services when none are named); throws `RemoteError("failed")`. */
	compose(
		conn: RemoteConn,
		spec: {
			project: string;
			action: "stop" | "start";
			sudo: boolean;
			services?: string[];
		},
		signal: AbortSignal,
	): Promise<void>;
	/** Moves a path to a new name on the server (nothing happens when it does not exist); refuses to replace. */
	moveAside(
		conn: RemoteConn,
		spec: { from: string; to: string; sudo: boolean },
		signal: AbortSignal,
	): Promise<void>;
	pull(
		conn: RemoteConn,
		spec: RemotePullSpec,
		io: RemoteTransferIo,
	): Promise<{ code: number | null }>;
	push(
		conn: RemoteConn,
		spec: RemotePushSpec,
		io: RemoteTransferIo,
	): Promise<{ code: number | null }>;
	/** `docker exec` of an argv in a container of the server, with streams (the SSH transport of the database dumps). */
	exec(
		conn: RemoteConn,
		container: string,
		argv: string[],
		options: RemoteExecOptions & { sudo: boolean },
	): Promise<RemoteExecResult>;
}
