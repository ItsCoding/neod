import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Duplex, type Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import { hostPattern, parseHostKey, shred, sshOptions } from "../remote/ssh.js";

// How box 1 reaches the agent of a box: a process whose stdin and stdout are the session. Over ssh it is `ssh` with the box's forced
// command behind it; in tests and in dev mode it is the agent as a local child process. Either way one `open()` is one session.

export interface BoxSession {
	/** The process's stdout (to read) and stdin (to write). Destroying it ends the session. */
	stream: Duplex;
	/** The process's stderr. Whoever opens a session drains it (a full pipe would stop the process). */
	stderr: Readable;
	/** Resolves when the process is gone; `code` is null when a signal ended it or it never started. */
	done: Promise<{ code: number | null }>;
	/**
	 * Ends the process (SIGTERM, SIGKILL if it does not leave). Output not read yet is thrown away and `stream` then ends as
	 * if it were complete: a reader that must not take part of it for all of it counts what it gets.
	 */
	kill(): void;
}

export interface BoxTransport {
	open(): BoxSession;
}

const KILL_GRACE_MS = 3000;

/** Wraps a child process in a duplex that back-pressures both ways, and ends the process when it is destroyed. */
function sessionOf(child: ChildProcess): BoxSession {
	const stdin = child.stdin;
	const stdout = child.stdout;
	const stderr = child.stderr;
	if (!stdin || !stdout || !stderr)
		throw new NeoError("INTERNAL", "The agent process has no pipes");
	let exited = false;
	let kill: ReturnType<typeof setTimeout> | undefined;
	// Set when the session is ended from this side: what the process still says is thrown away. It is taken from the pipe all
	// the same: a process whose output nobody reads never counts as gone (`close`), and `done` would never come.
	let dropped = false;
	const terminate = (): void => {
		dropped = true;
		stdout.resume();
		if (exited) return;
		child.kill("SIGTERM");
		kill ??= setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
		kill.unref();
	};
	let eof = false;
	const stream = new Duplex({
		read() {
			stdout.resume();
		},
		write(chunk, _encoding, callback) {
			stdin.write(chunk, (error) => callback(error ?? undefined));
		},
		final(callback) {
			stdin.end(() => callback());
		},
		destroy(error, callback) {
			terminate();
			callback(error);
		},
	});
	stdout.on("data", (chunk: Buffer) => {
		if (!dropped && !stream.push(chunk)) stdout.pause();
	});
	const end = (): void => {
		if (eof) return;
		eof = true;
		stream.push(null);
	};
	stdout.on("end", end);
	stdout.on("close", end);
	stdout.on("error", end);
	stdin.on("error", () => {
		// the process is gone or going: stdout's end tells the reader
	});
	stderr.on("error", () => {});
	const done = new Promise<{ code: number | null }>((resolve) => {
		const finish = (code: number | null): void => {
			exited = true;
			if (kill) clearTimeout(kill);
			end();
			resolve({ code });
		};
		child.once("error", () => finish(null));
		child.once("close", (code) => finish(code));
	});
	return { stream, stderr, done, kill: terminate };
}

/**
 * The agent as a local child process: `node <entry>` with exactly this environment. For tests and for dev mode, where nothing
 * leaves the machine and there is no ssh.
 */
export function localTransport(o: {
	entry: string;
	env: Record<string, string>;
}): BoxTransport {
	return {
		open() {
			return sessionOf(
				spawn(process.execPath, [o.entry], {
					env: { ...o.env },
					stdio: ["pipe", "pipe", "pipe"],
				}),
			);
		},
	};
}

const ADDRESS = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;

/** The address, port and host key of a box, checked; returns the host key as one clean `type base64` (no second line can hide in it). */
function checkTarget(o: {
	address: string;
	port: number;
	hostKey: string;
	privateKey?: string;
}): string {
	if (!ADDRESS.test(o.address))
		throw new NeoError("INVALID", "The box has an address ssh cannot use");
	if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535)
		throw new NeoError("INVALID", "The box has a port ssh cannot use");
	const key = parseHostKey(o.hostKey);
	if (!key)
		throw new NeoError("INVALID", "The box has a host key ssh cannot use");
	if (
		o.privateKey !== undefined &&
		(o.privateKey.trim() === "" || o.privateKey.includes("\0"))
	)
		throw new NeoError("INVALID", "The key for the box is not usable");
	return key.key;
}

/** The command line of `ssh` for one session of a box: the fixed options of `sshOptions`, the user `neo` and one fixed word. */
export function boxSshArgv(
	o: { address: string; port: number; hostKey: string },
	files: { keyFile: string; knownHostsFile: string },
): string[] {
	checkTarget(o);
	return [
		...sshOptions({ port: o.port, hostKey: o.hostKey }, files),
		"-T",
		"-l",
		"neo",
		"--",
		o.address,
		// The box's sshd forces its agent whatever is asked, so this word is not run; if the forced command were ever missing,
		// it makes ssh run a program that is not there instead of a login shell that would read box 1's protocol lines.
		"neo-agent",
	];
}

/** Prefix of the folders that hold a transport's key; `cleanBoxKeyLeftovers` removes what a crashed server left. */
const KEY_FOLDER = "neo-box-";

/** Removes key folders that a server which did not shut down cleanly left in `tmpDir`. Call it once at start, before any transport. */
export async function cleanBoxKeyLeftovers(tmpDir: string): Promise<void> {
	const names = await readdir(tmpDir).catch(() => [] as string[]);
	await Promise.all(
		names
			.filter((n) => n.startsWith(KEY_FOLDER))
			.map((n) => rm(join(tmpDir, n), { recursive: true, force: true })),
	);
}

/**
 * ssh to a box. The private key is written to a 0700 folder under `tmpDir` when the transport is made and stays there until
 * `dispose()` (which kills the open sessions, overwrites the files and removes the folder; the server's shutdown awaits it). The
 * key is never on a command line or in the environment.
 */
export function sshTransport(o: {
	address: string;
	port: number;
	hostKey: string;
	privateKey: string;
	tmpDir: string;
	/** For tests: another program in place of `ssh`, with arguments in front of ssh's own. */
	ssh?: { command: string; args?: string[] };
}): BoxTransport & { dispose(): Promise<void> } {
	// checked before anything is written, so a refused box leaves no key folder behind
	const hostKey = checkTarget(o);
	const dir = mkdtempSync(join(o.tmpDir, KEY_FOLDER));
	const keyFile = join(dir, "id");
	const knownHostsFile = join(dir, "known_hosts");
	try {
		chmodSync(dir, 0o700);
		writeFileSync(
			keyFile,
			o.privateKey.endsWith("\n") ? o.privateKey : `${o.privateKey}\n`,
			{ flag: "wx", mode: 0o600 },
		);
		writeFileSync(
			knownHostsFile,
			`${hostPattern(o.address, o.port)} ${hostKey}\n`,
			{ flag: "wx", mode: 0o600 },
		);
	} catch (error) {
		void shred(dir, [keyFile, knownHostsFile]);
		throw error;
	}
	const argv = boxSshArgv({ ...o, hostKey }, { keyFile, knownHostsFile });
	const open = new Set<BoxSession>();
	let disposed: Promise<void> | undefined;
	return {
		open() {
			if (disposed)
				throw new NeoError(
					"UNAVAILABLE",
					"The connection to the box was closed",
				);
			const session = sessionOf(
				spawn(o.ssh?.command ?? "ssh", [...(o.ssh?.args ?? []), ...argv], {
					env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C" },
					stdio: ["pipe", "pipe", "pipe"],
				}),
			);
			open.add(session);
			void session.done.then(() => open.delete(session));
			return session;
		},
		dispose() {
			disposed ??= (async () => {
				const sessions = [...open];
				for (const session of sessions) session.kill();
				await Promise.all(sessions.map((s) => s.done));
				await shred(dir, [keyFile, knownHostsFile]);
			})();
			return disposed;
		},
	};
}
