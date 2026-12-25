import { createHash } from "node:crypto";
import { chmod, mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oneLineHas } from "@neo/shared";
import { type RemoteConn, RemoteError, type RemoteHostKey } from "./types.js";

// The ssh and rsync command lines of other servers (B6). One function builds each; nothing else in neo starts ssh for this.
// The options are fixed: no ssh config file, no agent, no forwarding of any kind, no prompts, the one key, and a known_hosts file
// that holds only the key the owner trusted, with StrictHostKeyChecking=yes. A server whose key differs is refused by ssh itself.

/** `SHA256:` fingerprint of a public key blob, as OpenSSH prints it. */
export function fingerprintOfBlob(blob: Buffer): string {
	return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

const KEY_TYPE = /^[a-z0-9@.-]{1,64}$/;

/** `type base64` of a known_hosts key, checked to hold a key of that type; undefined for anything else. */
export function parseHostKey(text: string): RemoteHostKey | undefined {
	const [type, base64] = text.trim().split(/\s+/);
	if (!type || !base64 || !KEY_TYPE.test(type)) return undefined;
	const blob = Buffer.from(base64, "base64");
	if (blob.length < 8 || blob.length > 16_384) return undefined;
	const length = blob.readUInt32BE(0);
	if (blob.subarray(4, 4 + length).toString("latin1") !== type)
		return undefined;
	return {
		type,
		key: `${type} ${blob.toString("base64")}`,
		fingerprint: fingerprintOfBlob(blob),
	};
}

/** The keys in `ssh-keyscan` output (`<host> <type> <base64>` lines; comments start with `#`), without duplicates. */
export function parseKeyscan(output: string): RemoteHostKey[] {
	const found = new Map<string, RemoteHostKey>();
	for (const line of output.split("\n")) {
		if (line.startsWith("#")) continue;
		const [, type, base64] = line.trim().split(/\s+/);
		if (!type || !base64) continue;
		const key = parseHostKey(`${type} ${base64}`);
		if (key) found.set(key.fingerprint, key);
	}
	return [...found.values()];
}

/** The first field of a known_hosts line: the bare host on port 22, `[host]:port` otherwise. */
export const hostPattern = (address: string, port: number): string =>
	port === 22 ? address : `[${address}]:${port}`;

const SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** `[name, value]` pairs of ssh options: the one list `sshOptions` (as `-o Name=value`) and the config of a saved server draw on. */
export type SshOption = readonly [name: string, value: string];

/** Login: no agent, the one key, no prompts. */
export const STRICT_LOGIN_OPTIONS: readonly SshOption[] = [
	["BatchMode", "yes"],
	["IdentitiesOnly", "yes"],
	["IdentityAgent", "none"],
	["PreferredAuthentications", "publickey"],
	["StrictHostKeyChecking", "yes"],
];

/** Trust: only the given known_hosts file, no lookups of any other kind. */
export const STRICT_TRUST_OPTIONS: readonly SshOption[] = [
	["GlobalKnownHostsFile", "/dev/null"],
	["CheckHostIP", "no"],
	["UpdateHostKeys", "no"],
	["VerifyHostKeyDNS", "no"],
];

/** Nothing leaves the connection and nothing runs locally: no forwarding of any kind, no multiplexing, quiet. */
export const STRICT_CLOSED_OPTIONS: readonly SshOption[] = [
	["ForwardAgent", "no"],
	["ForwardX11", "no"],
	["ClearAllForwardings", "yes"],
	["PermitLocalCommand", "no"],
];

/** Timeouts and quiet logging. */
export const STRICT_LINK_OPTIONS: readonly SshOption[] = [
	["ControlMaster", "no"],
	["ControlPath", "none"],
	["LogLevel", "ERROR"],
	["ConnectTimeout", "10"],
	["ServerAliveInterval", "15"],
	["ServerAliveCountMax", "4"],
];

/** `ssh-rsa` is the key type, and as a signature algorithm it means RSA with SHA-1, which current OpenSSH servers no longer offer. */
export function hostKeyAlgorithmsOf(hostKey: string | null): string | null {
	const storedType = hostKey?.split(" ")[0] ?? null;
	return storedType === "ssh-rsa" ? "rsa-sha2-512,rsa-sha2-256" : storedType;
}

const asArgs = (options: readonly SshOption[]): string[] =>
	options.flatMap(([name, value]) => ["-o", `${name}=${value}`]);

/** The options every call has: ssh does not read a config file, forwards nothing, never asks, trusts only the given known_hosts. */
export function sshOptions(
	conn: Pick<RemoteConn, "port" | "hostKey">,
	files: { keyFile: string; knownHostsFile: string },
): string[] {
	const hostKeyType = hostKeyAlgorithmsOf(conn.hostKey);
	return [
		"-F",
		"/dev/null",
		"-p",
		String(conn.port),
		"-i",
		files.keyFile,
		...asArgs(STRICT_LOGIN_OPTIONS),
		"-o",
		`UserKnownHostsFile=${files.knownHostsFile}`,
		...asArgs(STRICT_TRUST_OPTIONS),
		...(hostKeyType ? ["-o", `HostKeyAlgorithms=${hostKeyType}`] : []),
		...asArgs(STRICT_CLOSED_OPTIONS),
		"-o",
		"ProxyCommand=none",
		"-o",
		"ProxyJump=none",
		...asArgs(STRICT_LINK_OPTIONS),
	];
}

/** The argv of `ssh` for one remote command line (a string the remote shell reads); the address and user are checked values. */
export function sshArgv(
	conn: Pick<RemoteConn, "address" | "port" | "user" | "hostKey">,
	files: { keyFile: string; knownHostsFile: string },
	remote: string,
): string[] {
	return [
		...sshOptions(conn, files),
		"-T",
		"-l",
		conn.user,
		"--",
		conn.address,
		remote,
	];
}

/** `user@host`, with the brackets an IPv6 address needs in rsync's `host:path` form. */
export const rsyncHost = (conn: Pick<RemoteConn, "address" | "user">): string =>
	`${conn.user}@${conn.address.includes(":") ? `[${conn.address}]` : conn.address}`;

/**
 * The value of rsync's `-e`: rsync splits it into words (single and double quotes group), then appends the host and its own
 * command. A word that is not made of plain characters is single quoted; one that holds a quote is refused.
 */
export function rsyncShell(sshWords: readonly string[]): string {
	return ["ssh", ...sshWords]
		.map((word) => {
			if (SAFE.test(word)) return word;
			if (word.includes("'") || /[\p{Cc}]/u.test(word))
				throw new Error("a path that rsync cannot be given");
			return `'${word}'`;
		})
		.join(" ");
}

/**
 * The oldest rsync this host runs against another server. 3.4.0 (January 2025) fixed the memory and path flaws that let a hostile
 * sender write outside the destination (CVE-2024-12084 to -12088 and -12747); Debian 13 ships 3.4.1. Below it neo does not copy
 * from other servers at all: the server is the thing that may be compromised, and this program receives its answer.
 */
export const RSYNC_MIN_VERSION = "3.4.0";

/** `3.4.1` out of `rsync --version` (`rsync  version 3.4.1  protocol version 32`), or null (openrsync, rsync 2.6.9, anything else). */
export function parseRsyncVersion(output: string): string | null {
	return (
		/^rsync\s+version\s+v?(\d+\.\d+(?:\.\d+)?)\b/m.exec(output)?.[1] ?? null
	);
}

const versionParts = (v: string): number[] =>
	v.split(".").map((n) => Number.parseInt(n, 10));

/** Whether this version is `RSYNC_MIN_VERSION` or newer. */
export function rsyncVersionOk(version: string | null): boolean {
	if (!version) return false;
	const have = versionParts(version);
	const need = versionParts(RSYNC_MIN_VERSION);
	for (let i = 0; i < Math.max(have.length, need.length); i += 1) {
		const a = have[i] ?? 0;
		const b = need[i] ?? 0;
		if (a !== b) return a > b;
	}
	return true;
}

/** An absolute path without `.` or `..` parts, `//`, a trailing slash (but `/`), or a control character. */
const cleanAbsolute = (path: string): boolean =>
	path.startsWith("/") &&
	!/[\p{Cc}]/u.test(path) &&
	!path.includes("//") &&
	(path === "/" || !path.endsWith("/")) &&
	path.split("/").every((s) => s !== "." && s !== "..");

/**
 * SQLite's shared-memory file (`<database>-shm`, the wal-index): a memory-mapped file of a running program that SQLite rebuilds from
 * the `-wal` file when the database is opened, so it is never part of a consistent copy. rsync cannot map a live one (`read errors
 * mapping ...: Permission denied` on a share such as sshfs/CIFS) and would fail the whole run for it. Every pull leaves them out, on
 * top of the owner's excludes. (rsync cannot restrict a pattern to files: a folder named `*-shm` is left out with its content too.)
 */
const SQLITE_SHM = "*-shm";

/**
 * rsync's arguments for a pull: everything below the server's paths, at their own paths, into `dest`.
 *
 * The sender is the other server, which may be compromised, so the receiver (this process, which runs as neo) is kept as tight as
 * rsync allows: `--munge-links` makes every symlink it receives inert (its target gets the prefix `/rsyncd-munged/`), so a hostile
 * file list cannot plant a link that a later entry is written through; the restore side (`rsyncPushArgs`) unmunges them again.
 * `--safe-links` is not used: on a receiver that munges it would drop every link. The destination is one folder that is checked
 * here, the sources are absolute server paths, and nothing else is a destination. A version of rsync older than
 * `RSYNC_MIN_VERSION` is refused before this runs (`localRsync`). `dryRun` changes nothing and prints `--stats`, to size a copy.
 */
export function rsyncPullArgs(
	conn: Pick<RemoteConn, "address" | "user">,
	shell: string,
	spec: {
		paths: readonly string[];
		excludes: readonly string[];
		dest: string;
		elevate: boolean;
		dryRun?: boolean;
	},
): string[] {
	if (!cleanAbsolute(spec.dest) || spec.dest === "/")
		throw new Error("a pull needs one folder of this host as its destination");
	if (spec.paths.length === 0 || !spec.paths.every(cleanAbsolute))
		throw new Error("a pull needs absolute server paths");
	return [
		"-aHAX",
		"--numeric-ids",
		"--delete",
		"--delete-excluded",
		"--fake-super",
		"--munge-links",
		...(spec.dryRun ? ["--dry-run"] : []),
		// the server's names are sent as they are, not read by a shell (and wildcards were refused when the folder was chosen)
		"-s",
		"--relative",
		"--stats",
		// the whole run's progress on one line (`  1,234,567  45%   12.3MB/s    0:00:12`), for the job's log; a dry run only counts
		...(spec.dryRun ? [] : ["--info=progress2"]),
		"--timeout=300",
		"-e",
		shell,
		...(spec.elevate ? ["--rsync-path=sudo -n rsync"] : []),
		...[SQLITE_SHM, ...spec.excludes.filter((e) => e !== SQLITE_SHM)].map(
			(e) => `--exclude=${e}`,
		),
		...spec.paths.map((p) => `${rsyncHost(conn)}:${p}`),
		`${spec.dest}/`,
	];
}

/** rsync's arguments for a push: a folder's content (or one file) to a path of the server. */
export function rsyncPushArgs(
	conn: Pick<RemoteConn, "address" | "user">,
	shell: string,
	spec: { source: string; isDir: boolean; target: string; elevate: boolean },
): string[] {
	return [
		"-aHAX",
		"--numeric-ids",
		"--fake-super",
		// the links of a mirror are munged (see `rsyncPullArgs`); this is the sending side, where the option unmunges them again.
		// It stays on this side: the server receives the real targets.
		"--munge-links",
		"-s",
		"--stats",
		"--timeout=300",
		"-e",
		shell,
		...(spec.elevate ? ["--rsync-path=sudo -n rsync"] : []),
		spec.isDir ? `${spec.source}/` : spec.source,
		`${rsyncHost(conn)}:${spec.isDir ? `${spec.target}/` : spec.target}`,
	];
}

const SSH_LOGIN_REFUSED = /^(?:\S+: )?Permission denied \(([a-z][a-z,-]*)\)/im;

/** Strips everything but printable ASCII (a server's text is data, not terminal output). */
const printable = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?");

/**
 * One rsync complaint: `rsync: [sender] opendir "/x" failed: Permission denied (13)`. `what` is the part after `rsync: [side] `,
 * `path` its first quoted words, `reason` the words and number at its end, after the path and the last `:`, `(` or `)`. Plain
 * string work, not a pattern: the server chooses these lines, and a pattern takes quadratic time on a long one.
 */
function rsyncComplaint(
	line: string,
): { what: string; path: string; reason: string } | undefined {
	if (!line.startsWith("rsync: ")) return;
	const what = line.slice("rsync: ".length).replace(/^\[\w+\] /, "");
	const open = what.indexOf('"');
	const close = what.indexOf('"', open + 1);
	if (open < 0 || close <= open + 1) return;
	const paren = what.lastIndexOf("(");
	if (what[paren - 1] !== " " || !what.endsWith(")")) return;
	if (!/^\d+$/.test(what.slice(paren + 1, -1))) return;
	const words = what.slice(0, paren - 1);
	const from =
		1 +
		Math.max(
			close,
			words.lastIndexOf(":"),
			words.lastIndexOf("("),
			words.lastIndexOf(")"),
		);
	const letter = words.slice(from).search(/[A-Za-z]/);
	if (letter < 0) return;
	return {
		what,
		path: what.slice(open + 1, close),
		reason: what.slice(from + letter),
	};
}

/** Up to three paths rsync complained about, with their reasons, as `opendir "/x" failed: Permission denied (13)`. */
function rsyncComplaints(lines: readonly string[]): {
	text: string;
	reason: string;
}[] {
	const seen = new Set<string>();
	const found: { text: string; reason: string }[] = [];
	for (const raw of lines) {
		const complaint = rsyncComplaint(printable(raw).trim());
		if (!complaint || seen.has(complaint.path)) continue;
		const { what, path, reason } = complaint;
		seen.add(path);
		// a function: as a string, a `$&` of a path would be read as a pattern
		found.push({ text: what.replace(path, () => path.slice(0, 200)), reason });
		if (found.length === 3) break;
	}
	return found;
}

/** A shell saying rsync itself is missing (`bash: rsync: command not found`, `sudo: rsync: command not found`, `sh: 1: rsync: not found`); a line about another command does not match. */
// sh and bash name the command first; zsh and fish (a login shell) name it last
const RSYNC_MISSING =
	/^(?:[\w./-]+: )*(?:line \d+: )?rsync: (?:command )?not found\b|^(?:zsh(?::\d+)?: command not found: rsync$|fish: Unknown command:? '?rsync'?$)/i;

/** Only sudo's own refusals, not its harmless warnings (`sudo: setrlimit(...)`, `sudo: unable to resolve host ...`). */
const SUDO_REFUSED = [
	/^sudo: (?:a password is required|a terminal is required|sorry, you must have a tty|no tty present)/i,
	/\bis not allowed to execute\b/i,
	/\bis not in the sudoers file\b/i,
	/^sorry, user \S+ may not run sudo/i,
];

/** The `--stats` block rsync prints at the end (not what went wrong). */
export const RSYNC_STATS =
	/^(?:Number of |Total (?:file size|transferred file size|bytes sent|bytes received)|Literal data|Matched data|File list |sent [\d,.]+ bytes|total size is)/i;

/**
 * What a failed rsync (any exit code; ssh's own 255 is told apart before, see `classifySshFailure`, but sudo and unclassified 255s
 * end up here too) tells the owner. In this order: rsync missing on the server; otherwise a sentence by its exit code, then up to
 * three of the paths it complained about with their reasons (from its stderr lines, printable characters only); sudo's own refusal
 * only when rsync named no file (if it did, sudo ran it). A permission problem gets the hint that fits: neo reads as the SSH user
 * unless `elevate`, and root cannot read what a network mount hides from it.
 */
export function describeRsyncFailure(
	code: number,
	lines: readonly string[],
	opts: { elevate: boolean },
): string {
	const cleaned = lines.map((l) => printable(l).trim()).filter((l) => l !== "");
	if (code === 127 || cleaned.some((l) => RSYNC_MISSING.test(l)))
		return "rsync is not installed on the server";
	const complaints = rsyncComplaints(lines);
	// sudo refused to run rsync (any exit code: rsync itself only sees the connection close): a rights problem, not a network one
	const sudoLine =
		complaints.length === 0
			? cleaned.find((l) => SUDO_REFUSED.some((re) => re.test(l)))
			: undefined;
	if (sudoLine)
		return [
			"sudo did not let neod run rsync on the server (permissions): allow sudo for rsync (the neod sudoers rule needs rsync's path: the one `command -v rsync` prints, e.g. /usr/bin/rsync)",
			`rsync said: ${sudoLine.slice(0, 200)}`,
		].join(". ");
	const head =
		code === 23 || code === 24
			? "Some files could not be read on the server"
			: code === 12 || code === 30 || code === 35
				? code === 12
					? "The connection to the server broke while copying (rsync code 12)"
					: `The connection to the server timed out while copying (rsync code ${code})`
				: `rsync failed (code ${code})`;
	const parts = [head];
	// `read errors mapping "<file>"`: rsync could not map a file that a running program holds open (a database's memory file); it
	// is about that file being in use, not about rights or the mount's options
	const inUse = complaints.filter((c) => /^read errors mapping /.test(c.text));
	if (inUse.length > 0)
		parts.push(
			"a file that a running program holds open could not be read while it is in use (stop the program during the backup, or leave the file out)",
		);
	if (
		complaints.some(
			(c) => !inUse.includes(c) && /Permission denied/i.test(c.reason),
		)
	)
		parts.push(
			opts.elevate
				? "root cannot read it either: a network mount (sshfs/CIFS) needs allow_other or matching uid options"
				: "neod reads as the SSH user; allow sudo for rsync",
		);
	// last: the paths are long, and a message is cut at its end (the hint must stay)
	if (complaints.length > 0)
		parts.push(`rsync said: ${complaints.map((c) => c.text).join("; ")}`);
	else {
		// no file named: whatever the server said last (not rsync's own trailer or the boilerplate about the closed connection)
		const said = cleaned
			.filter(
				(l) =>
					!/^rsync error: /i.test(l) &&
					!/connection unexpectedly closed/i.test(l) &&
					!RSYNC_STATS.test(l),
			)
			.slice(-2)
			.map((l) => l.slice(0, 200));
		if (said.length > 0) parts.push(`rsync said: ${said.join("; ")}`);
	}
	return parts.join(". ");
}

/** What ssh printed when it could not run the command, as a failure of one kind. `stderr` is cut to its first lines. */
export function classifySshFailure(stderr: string): RemoteError {
	const text = stderr.replace(/[^\x20-\x7e\n]/g, "?").trim();
	// no `.*` and no two open-ended parts around one mark: the other side chooses these lines, see `oneLineHas`
	if (
		/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(
			text,
		) ||
		oneLineHas(text, ["host key for "], " has changed")
	)
		return new RemoteError("host-key-changed", "its host key changed");
	// Only ssh's own refusal of the login: a line that starts with `Permission denied (publickey,password).` (after an optional
	// `user@host: `). rsync's `... failed: Permission denied (13)` about a file on the server is not that.
	const refused = SSH_LOGIN_REFUSED.exec(text)?.[1];
	if (refused) return new RemoteError("auth", `Permission denied (${refused})`);
	const first = text.split("\n").find((l) => l.trim() !== "") ?? "";
	const cleaned = first
		.replace(/^ssh: /, "")
		// `user@host: `; the part before the first `@` holds no other, so there is one place to split
		.replace(/^[^ ][^ @]*@[^ ]+: /, "")
		.slice(0, 200);
	if (
		/Connection (refused|timed out|reset|closed)|timed out|No route|Could not resolve|Name or service not known|Network is unreachable|Host is down|kex_exchange|banner exchange/i.test(
			text,
		)
	)
		return new RemoteError(
			"unreachable",
			cleaned || "the server cannot be reached",
		);
	return new RemoteError("failed", cleaned || "ssh failed");
}

export interface SshFiles {
	keyFile: string;
	knownHostsFile: string;
	/** Overwrites the files with zeros and removes the private folder. Safe to call twice. */
	dispose(): Promise<void>;
}

/** Overwrites with zeros, then removes (best effort on the overwrite). */
export async function shred(dir: string, files: string[]): Promise<void> {
	for (const file of files) {
		try {
			const { size } = await stat(file);
			const handle = await open(file, "r+");
			try {
				await handle.write(Buffer.alloc(size));
				await handle.sync();
			} finally {
				await handle.close();
			}
		} catch {
			// missing or not writable: the removal below is what counts
		}
	}
	await rm(dir, { recursive: true, force: true });
}

/**
 * The key and the known_hosts file of one call, in a private folder (0700) with files made 0600 at creation. `hostKey` is the only
 * line of the known_hosts file; without one the file is empty and every host is refused.
 */
export async function makeSshFiles(
	conn: Pick<RemoteConn, "address" | "port" | "hostKey" | "privateKey">,
	baseDir?: string,
): Promise<SshFiles> {
	const base =
		baseDir ?? process.env.RUNTIME_DIRECTORY?.split(":")[0] ?? tmpdir();
	const dir = await mkdtemp(join(base, "neo-srv-"));
	const keyFile = join(dir, "id");
	const knownHostsFile = join(dir, "known_hosts");
	try {
		await chmod(dir, 0o700);
		const key = conn.privateKey.endsWith("\n")
			? conn.privateKey
			: `${conn.privateKey}\n`;
		await writeFile(keyFile, key, { flag: "wx", mode: 0o600 });
		await writeFile(
			knownHostsFile,
			conn.hostKey
				? `${hostPattern(conn.address, conn.port)} ${conn.hostKey}\n`
				: "",
			{ flag: "wx", mode: 0o600 },
		);
	} catch (error) {
		await shred(dir, [keyFile, knownHostsFile]);
		throw error;
	}
	let disposed: Promise<void> | undefined;
	return {
		keyFile,
		knownHostsFile,
		dispose() {
			disposed ??= shred(dir, [keyFile, knownHostsFile]);
			return disposed;
		},
	};
}
