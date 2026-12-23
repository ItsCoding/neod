import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IPty } from "@lydell/node-pty";

// The tests' side of `fake-ssh-askpass.mjs`: the scenario it plays, the log it writes, and the three ways neod starts `ssh`
// (to the end, with pipes, under a terminal), each mapped to the fake. The process tree is the real one, so the askpass program,
// its main and the channel run exactly as in production; only `ssh` is fake, and the parent of a process is read with `ps`.

const FAKE = fileURLToPath(new URL("./fake-ssh-askpass.mjs", import.meta.url));

export const DEST_PASSWORD = "pw-PLANTED-7f3a9c";
export const JUMP_PASSWORD = "pw-JUMP-PLANTED-41b2";
export const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
export const OTHER_HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGNlcnRpZmljYXRlZm9yYXRlc3Q";

/** What one server of the fake does. */
export interface FakeServer {
	hostKey?: string;
	methods?: string[];
	password?: string;
	/** The keyboard-interactive requests, each a list of prompts; the first takes the password. */
	kbdint?: string[][];
	expired?: "change-request" | "no-shell";
	/** "refused": the server takes keys but not this one. */
	key?: "refused";
	/** true: the connection times out; a string: the reason ssh prints. */
	unreachable?: boolean | string;
	/** After the login: what is printed on standard error and the exit code, instead of the command. */
	after?: {
		stderr: string;
		code: number;
		/** The login check gets it too, not only the calls after it. */
		check?: boolean;
	};
	/** The output of the command, instead of the usual one. */
	stdout?: string;
	/** Printed (exit 255) after a password it does not take, instead of asking again. */
	hangup?: string;
	/** Printed (exit 255) before any password question. */
	drop?: string;
	/** The unix socket where the test serves SFTP itself: the subsystem is piped to it. Without it, only a version answer. */
	sftp?: string;
	/** Says nothing more once it has the password ("sftp": only to the SFTP subsystem). */
	stall?: boolean | "sftp";
	/** How long it checks the password before it says yes or no, in ms. */
	slow?: number;
	/** How long the connection takes before the first question (connect, key exchange), in ms. */
	handshake?: number;
	/** After the login: how long the answer to the command takes, in ms (a slow line). */
	lag?: number;
	/** After the login the call is at work and never ends ("check": the login check too). */
	busy?: boolean | "check";
	/** The login is taken and ssh's `LocalCommand` leaves nothing. */
	unmarked?: boolean;
	/** Answers nothing: at its own port, and as the far side of a jump host's channel. */
	hang?: boolean;
	noShell?: boolean;
	exit?: number;
	sessions?: string;
}

export interface FakeEvent {
	pid: number;
	event:
		| "start"
		| "ask"
		| "askpass-ended"
		| "send"
		| "login"
		| "command"
		| string;
	hop: "dest" | "jump";
	ppid?: number;
	argv?: string[];
	env?: Record<string, string>;
	dirMode?: number;
	files?: Record<string, { mode: number; content: string }>;
	prompt?: string;
	method?: string;
	answers?: string[];
	server?: string;
	command?: string;
	code?: number | null;
}

export function procParent(pid: number): number | null {
	try {
		const ppid = Number(
			execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim(),
		);
		return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
	} catch {
		return null;
	}
}

/** One `ssh` neod started: its arguments, the environment it was given (undefined: neod's own) and the process. */
export interface FakeCall {
	kind: "exec" | "pipe" | "pty";
	file: string;
	args: string[];
	env: Record<string, string> | undefined;
	child: ChildProcess;
}

/**
 * `second`: how long a second of a time limit lasts, in ms, for ssh's own limit and for neod's alike, so that they end in the
 * order they have in production.
 */
export function fakeSsh(
	dir: string,
	servers: Record<string, FakeServer>,
	{ second = 1000 }: { second?: number } = {},
) {
	const scenarioFile = join(dir, "scenario.json");
	const log = join(dir, "fake.log");
	const state: Record<string, FakeServer> = {};
	// the `ssh` a ProxyCommand finds on its PATH is the fake too (same process id: `exec` all the way)
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, "ssh"),
		`#!/bin/sh\nexec '${process.execPath}' '${FAKE}' '${scenarioFile}' "$@"\n`,
		{ mode: 0o755 },
	);
	const save = () =>
		writeFileSync(
			scenarioFile,
			JSON.stringify({ log, bin, second, servers: state }),
		);
	const set = (at: string, server: FakeServer) => {
		state[at] = {
			hostKey: HOST_KEY,
			methods: ["publickey", "password"],
			...server,
		};
		save();
	};
	for (const [at, server] of Object.entries(servers)) set(at, server);

	const calls: FakeCall[] = [];
	const start = (
		kind: FakeCall["kind"],
		file: string,
		args: string[],
		env: Record<string, string> | undefined,
	): ChildProcess => {
		const child = spawn(process.execPath, [FAKE, scenarioFile, ...args], {
			env: env ?? process.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		child.stdin?.on("error", () => {});
		calls.push({ kind, file, args, env, child });
		return child;
	};

	/** Every `ssh` that runs to its end: what the fake printed, `-1` for one that was killed. */
	const exec = (
		file: string,
		args: string[],
		options: {
			env?: Record<string, string>;
			started?: (pid: number | undefined, kill: () => void) => void;
			timeoutMs?: number;
			after?: Promise<void>;
		} = {},
	): Promise<{
		code: number;
		stdout: string;
		stderr: string;
		stopped?: true;
	}> =>
		new Promise((resolve) => {
			const child = start("exec", file, args, options.env);
			// as `runSsh` ends one: the pipes go too, which a ssh under it may still hold
			options.started?.(child.pid, () => {
				child.stdout?.destroy();
				child.stderr?.destroy();
				child.kill("SIGKILL");
			});
			let stdout = "";
			let stderr = "";
			let stopped = false;
			child.stdout?.on("data", (chunk) => {
				stdout += chunk;
			});
			child.stderr?.on("data", (chunk) => {
				stderr += chunk;
			});
			// as `execFile` does at its time limit: the pipes go too, which a ssh under it may still hold
			let timer: ReturnType<typeof setTimeout> | undefined;
			let over = false;
			const arm = () => {
				if (over) return;
				timer = setTimeout(
					() => {
						stopped = true;
						child.stdout?.destroy();
						child.stderr?.destroy();
						child.kill("SIGTERM");
					},
					// `runSsh`'s 15 s where neod gives none
					((options.timeoutMs ?? 15_000) * second) / 1000,
				);
			};
			// `after`: the limit counts from the end of the sign-in
			if (options.after) void options.after.then(arm);
			else arm();
			child.stdin?.end();
			child.once("close", (code) => {
				over = true;
				clearTimeout(timer);
				// as `runSsh` tells it: a process that exits by itself at the time limit was stopped all the same
				resolve({
					code: code ?? -1,
					stdout,
					stderr,
					...(stopped && code !== null ? { stopped: true } : {}),
				});
			});
		});

	const spawnProcess = (
		file: string,
		args: string[],
		env?: Record<string, string>,
	): ChildProcess => start("pipe", file, args, env);

	/** `ssh` under a terminal: both streams as one, as a pty gives them. */
	const spawnPty = (
		file: string,
		args: string[],
		options: { env?: Record<string, string> },
	): IPty => {
		const child = start("pty", file, args, options.env);
		const output: Buffer[] = [];
		const listeners = new Set<(chunk: Buffer) => void>();
		const push = (chunk: Buffer) => {
			output.push(chunk);
			for (const listener of listeners) listener(chunk);
		};
		child.stdout?.on("data", push);
		child.stderr?.on("data", push);
		return {
			pid: child.pid,
			onData(cb: (chunk: Buffer) => void) {
				listeners.add(cb);
				return { dispose: () => void listeners.delete(cb) };
			},
			onExit(cb: (exit: { exitCode: number; signal?: number }) => void) {
				const exited = () =>
					cb(
						child.signalCode
							? { exitCode: 0, signal: 9 }
							: { exitCode: child.exitCode ?? 0 },
					);
				if (child.exitCode !== null || child.signalCode !== null) exited();
				else child.once("close", exited);
				return { dispose: () => {} };
			},
			write: (data: string | Buffer) => void child.stdin?.write(data),
			resize: () => {},
			pause: () => {},
			resume: () => {},
			// node-pty's own default is SIGHUP
			kill: (signal: NodeJS.Signals = "SIGHUP") => void child.kill(signal),
		} as unknown as IPty;
	};

	const events = (): FakeEvent[] =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as FakeEvent)
			: [];

	return {
		set,
		exec,
		spawnProcess,
		spawnPty,
		parentOf: procParent,
		calls,
		events,
		/** Every answer a server would have received, the empty ones included. */
		sends: () => events().filter((e) => e.event === "send"),
		asks: () => events().filter((e) => e.event === "ask"),
		of: (event: string) => events().filter((e) => e.event === event),
	};
}

export type FakeSsh = ReturnType<typeof fakeSsh>;

/** The forms a secret could hide in: as it is, base64 (at any offset) and escaped as in JSON. */
export function formsOf(secret: string): string[] {
	const forms = [secret, JSON.stringify(secret).slice(1, -1)];
	for (let shift = 0; shift < 3; shift += 1) {
		const encoded = Buffer.from(`${"x".repeat(shift)}${secret}`).toString(
			"base64",
		);
		// the characters that depend on the secret alone
		forms.push(
			encoded.slice(
				shift === 0 ? 0 : 4,
				Math.floor(((shift + Buffer.byteLength(secret)) * 4) / 3) - 1,
			),
		);
	}
	return [...new Set(forms.filter((f) => f.length >= 6))];
}

/** The names of the places a secret is in (none, for a passing test): `places` maps a name to anything that was seen. */
export function leaks(
	places: Record<string, unknown>,
	secrets: string[] = [DEST_PASSWORD, JUMP_PASSWORD],
): string[] {
	const found: string[] = [];
	for (const [name, value] of Object.entries(places)) {
		const text = typeof value === "string" ? value : JSON.stringify(value);
		if (secrets.some((s) => formsOf(s).some((f) => text?.includes(f))))
			found.push(name);
	}
	return found;
}
