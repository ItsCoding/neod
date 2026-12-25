import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { type IPty, spawn } from "@lydell/node-pty";
import { NeoError } from "@neo/shared/errors";
import {
	CLAUDE_READ_SCRIPT,
	CLAUDE_READ_TIMEOUT_MS,
	checkClaudeRead,
	claudeReadArgs,
	parseClaudeRead,
} from "../claude-read.js";
import { keyAllowsForwarding, TERMINAL_KEY_OPTIONS } from "../key-options.js";
import { driveScript, PASTE_SCRIPT, pasteArgs } from "../paste.js";
import type {
	AttachOptions,
	PtyAttachment,
	RemoteExit,
	RemoteSession,
	TerminalDriver,
	TerminalSpec,
	TerminalTargetResolver,
} from "../ports.js";
import { chunkOf, writePty } from "../pty.js";
import { serverFailureText } from "../remote/server-ssh.js";
import { RemoteError } from "../remote/types.js";
import {
	collectBytes,
	collectScript,
	SOCKET_PATH,
	SOCKET_PATH_MAX,
} from "../script.js";
import { createFakeSftpServer } from "../sftp/fake-server.js";
import { createMockClaudeServers } from "./claude-server.js";
import { createMockServerFolders, MOCK_SERVER_HOME } from "./server-files.js";
import type { MockSshServers } from "./ssh-servers.js";
import { isVsCodeScript, mockVsCodeScript } from "./vscode-server.js";

/** Output kept per session: replayed to a new attachment (tmux repaints the screen) and returned by `capture`. */
const RING_BYTES = 256 * 1024;

/** OSC 52 (`ESC ] 52 ; ... BEL|ST`): a copy is an event, not screen content. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC and BEL are the sequence
const CLIPBOARD_WRITE = /\x1b\]52;[^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * What a new attachment is replayed. tmux repaints the screen, which never holds a copy that happened earlier; the mock
 * replays raw output, so it leaves the clipboard sequences out (else every attach would copy again).
 */
const withoutClipboardWrites = (ring: Buffer): Buffer =>
	ring.includes(0x1b)
		? Buffer.from(
				ring.toString("latin1").replace(CLIPBOARD_WRITE, ""),
				"latin1",
			)
		: ring;

interface Entry {
	pty: IPty;
	createdAt: number;
	cwd: string;
	command: string | null;
	ring: Buffer;
	clients: number;
	listeners: Set<(chunk: Uint8Array) => void>;
	/** Attachments that asked to pause: the one shared PTY is read only while nobody has. */
	paused: number;
	exits: Set<(code: number | null) => void>;
	/** The target the session was made for: `host`, a box or a saved server (their shells are local ones here: there is no second machine). */
	target: string;
	/** A saved server's session that the real driver would keep in neod, not in tmux. */
	kept: boolean;
	/** The address of the saved server it is on. */
	address?: string;
}

/** What tmux would name as the pane's program: the command's first word, without its path. */
const programOf = (command: string | null): string =>
	/^\s*(?:[^\s]*\/)?([A-Za-z0-9._+-]+)/.exec(command ?? "")?.[1] ?? "sh";

/** The folder name of the Git repository at or above `cwd`, like the real driver's look. */
function repoOf(cwd: string): string | null {
	for (let dir = cwd; dir !== dirname(dir); dir = dirname(dir))
		if (existsSync(join(dir, ".git"))) return basename(dir);
	return null;
}

/** The id of a saved server (see SshServerId in @neo/shared). */
const SERVER_TARGET = /^srv-[0-9a-f]{8}$/;

/** The id of a box (see BoxId in @neo/shared). */
const BOX_TARGET = /^box-[0-9a-f]{8}$/;

/**
 * Two pretend machines to look at what is said about a target that does not answer as usual (`laggingMachines`): `slow-vm`
 * takes `SLOW_LIST_MS` to list its sessions, `stuck-vm` lists them once after a session was opened and then no more.
 */
const LAGGING = ["slow-vm", "stuck-vm"].map((id) => ({
	id,
	label: id,
	kind: "vm" as const,
	state: "available" as const,
}));
export const SLOW_LIST_MS = 8000;

/**
 * One local PTY per session (`/bin/sh -i`, or `/bin/sh -c <command>`), in memory. Detaching does not kill it,
 * a mirror cannot write or resize, and the session is gone when its process exits, like a tmux session.
 */
export function createMockTerminal(
	now: () => number = Date.now,
	options: {
		/** The environment of the paste script (its `HOME` / `XDG_CACHE_HOME` pick the folder); the server's by default. */
		env?: NodeJS.ProcessEnv;
		/**
		 * The options in front of neo's key on the (pretend) machine. Like a real sshd the mock refuses every connection
		 * through a forward when they do not allow forwarding, so the keys of the installer and of the enrolment are
		 * tested for it. Defaults to the options neo installs.
		 */
		keyOptions?: string | (() => string);
		/** The pretend saved servers: a connection to one asks them first, like ssh would. */
		sshServers?: Pick<MockSshServers, "login">;
		/** Where the pretend servers' files are made (a new temporary folder by default). */
		serverFiles?: string;
		/** Adds the two pretend machines of `LAGGING` (`NEO_MOCK_SLOW_TERMINAL=1`). */
		laggingMachines?: boolean;
		/** How long `slow-vm` takes to list; a test makes it short. */
		slowListMs?: number;
	} = {},
): TerminalDriver {
	const sessions = new Map<string, Entry>();
	const serverFolder = createMockServerFolders(options.serverFiles);
	const claudeOnServer = createMockClaudeServers({
		now,
		sessions: (address) =>
			[...sessions]
				.filter(([, entry]) => entry.address === address && !entry.kept)
				.map(([id]) => id),
	});
	/** The listings `stuck-vm` still answers. */
	let stuckAnswers = 1;
	let resolver: TerminalTargetResolver | undefined;

	const entryFor = (id: string): Entry => {
		const entry = sessions.get(id);
		if (!entry) throw new Error(`no such session: ${id}`);
		return entry;
	};

	/**
	 * A box and a saved server answer like the real driver: one that cannot be reached or refuses is refused before anything
	 * runs. A server's `opening` connection logs in; listing and attaching do only where its sessions live in tmux there. The
	 * line a server's session starts with is returned.
	 */
	const reach = async (
		target: string | undefined,
		opening = false,
	): Promise<{ line: string; kept: boolean; address: string } | undefined> => {
		if (target === undefined) return;
		if (BOX_TARGET.test(target)) await resolver?.resolve(target);
		if (!SERVER_TARGET.test(target)) return;
		const server = (await resolver?.resolve(target))?.server;
		if (!server || (!opening && server.keep === "neod")) return;
		const { endpoint, label = endpoint.address, jumpLabel } = server;
		try {
			await options.sshServers?.login(endpoint, server.report);
		} catch (error) {
			if (!(error instanceof RemoteError)) throw error;
			throw serverFailureText(error, {
				name: label,
				address: endpoint.address,
				port: endpoint.port,
				user: endpoint.user,
				...(endpoint.jump
					? { jumpName: jumpLabel, jumpUser: endpoint.jump.user }
					: {}),
			});
		}
		return {
			line: `mock server ${label} (${endpoint.address}): a local shell stands in for it`,
			kept: server.keep === "neod",
			address: endpoint.address,
		};
	};

	/**
	 * The pretend saved server a script, a read or a forward is for; undefined: not one. Like the real driver it refuses a saved
	 * server without `savedServer`, so that nothing of a machine's runs on this computer for one.
	 */
	const savedServerOf = async (
		target: string | undefined,
		savedServer: true | undefined,
	): Promise<string | undefined> => {
		if (target === undefined || !SERVER_TARGET.test(target)) return;
		if (savedServer !== true)
			throw new NeoError("UNAVAILABLE", "Not available on saved servers");
		return (await reach(target, true))?.address;
	};

	return {
		runsHere: true,

		holdServer(target) {
			return {
				connect: async () => {
					await reach(target, true);
				},
				release: () => {},
			};
		},

		resetServer() {},

		useResolver(next) {
			resolver = next;
		},

		async targets() {
			const others = ((await resolver?.targets()) ?? []).filter(
				(target) => target.kind === "box" || target.kind === "server",
			);
			return [
				{ id: "host", label: "This host", kind: "host" },
				...(options.laggingMachines ? LAGGING : []),
				...others,
			];
		},

		async ensure(spec: TerminalSpec) {
			const first = await reach(spec.target, true);
			if (spec.target === "stuck-vm") stuckAnswers = 1;
			if (sessions.has(spec.id)) return;
			const cwd = spec.cwd ?? process.env.HOME ?? process.cwd();
			const pty = spawn(
				"/bin/sh",
				spec.command ? ["-c", spec.command] : ["-i"],
				{
					name: "xterm-256color",
					cols: 80,
					rows: 24,
					cwd,
					env: {
						PATH: process.env.PATH ?? "/usr/bin:/bin",
						HOME: process.env.HOME ?? cwd,
						LANG: "C.UTF-8",
						TERM: "xterm-256color",
					},
					encoding: null,
				},
			);
			const entry: Entry = {
				pty,
				createdAt: now(),
				cwd,
				command: spec.command ?? null,
				ring: first ? Buffer.from(`${first.line}\r\n`) : Buffer.alloc(0),
				kept: first?.kept ?? false,
				...(first ? { address: first.address } : {}),
				clients: 0,
				paused: 0,
				listeners: new Set(),
				exits: new Set(),
				target: spec.target,
			};
			sessions.set(spec.id, entry);
			pty.onData((data) => {
				const chunk = Buffer.from(chunkOf(data));
				entry.ring = Buffer.concat([entry.ring, chunk]).subarray(-RING_BYTES);
				for (const listener of entry.listeners) listener(chunk);
			});
			pty.onExit(({ exitCode }) => {
				if (sessions.get(spec.id) === entry) sessions.delete(spec.id);
				for (const cb of entry.exits) cb(exitCode);
			});
		},

		async list(target?: string): Promise<RemoteSession[]> {
			await reach(target);
			if (options.laggingMachines && target === "slow-vm")
				await new Promise((resolve) =>
					setTimeout(resolve, options.slowListMs ?? SLOW_LIST_MS),
				);
			if (
				options.laggingMachines &&
				target === "stuck-vm" &&
				stuckAnswers-- <= 0
			)
				throw new NeoError(
					"UNAVAILABLE",
					"ssh to the machine failed: Connection timed out",
				);
			return [...sessions]
				.filter(([, entry]) => entry.target === (target ?? "host"))
				.map(([id, entry]) => {
					const repo = repoOf(entry.cwd);
					return {
						id,
						name: `neo-${id}`,
						createdAt: entry.createdAt,
						attachedClients: entry.clients,
						paneCommand: programOf(entry.command),
						cwd: entry.cwd,
						...(repo ? { repo } : {}),
					};
				});
		},

		async has(id, target) {
			await reach(target);
			return sessions.get(id)?.target === (target ?? "host")
				? "running"
				: "no-session";
		},

		async adopt() {
			throw new Error("the mock host has no sessions that neod did not start");
		},

		kept: (id) => sessions.get(id)?.kept === true,

		endKept(target, only) {
			const ids = [...sessions]
				.filter(
					([id, entry]) =>
						entry.kept &&
						entry.target === target &&
						(only === undefined || id === only),
				)
				.map(([id]) => id);
			for (const id of ids) {
				sessions.get(id)?.pty.kill();
				sessions.delete(id);
			}
			return ids;
		},

		async attach(id: string, options: AttachOptions): Promise<PtyAttachment> {
			await reach(options.target);
			const entry = entryFor(id);
			const control = options.mode === "control";
			if (control) entry.pty.resize(options.cols, options.rows);
			entry.clients += 1;
			let open = true;
			let paused = false;
			const setPaused = (value: boolean) => {
				if (paused === value) return;
				paused = value;
				entry.paused += value ? 1 : -1;
				if (value && entry.paused === 1) entry.pty.pause();
				if (!value && entry.paused === 0) entry.pty.resume();
			};
			let onData: ((chunk: Uint8Array) => void) | undefined;
			let onExit: ((code: number | null) => void) | undefined;
			const forward = (chunk: Uint8Array) => onData?.(chunk);
			const exited = (code: number | null) => onExit?.(code);
			entry.listeners.add(forward);
			entry.exits.add(exited);
			const close = () => {
				if (!open) return;
				setPaused(false);
				open = false;
				entry.clients -= 1;
				entry.listeners.delete(forward);
				entry.exits.delete(exited);
			};
			return {
				pause: () => open && setPaused(true),
				resume: () => setPaused(false),
				onData(cb) {
					onData = cb;
					const replay =
						options.replay === false
							? Buffer.alloc(0)
							: withoutClipboardWrites(entry.ring);
					if (replay.length > 0) queueMicrotask(() => open && cb(replay));
				},
				onExit(cb) {
					onExit = cb;
				},
				write(data) {
					if (control && open) writePty(entry.pty, data);
				},
				resize(cols, rows) {
					if (control && open) entry.pty.resize(cols, rows);
				},
				close,
			};
		},

		async kill(id) {
			const entry = sessions.get(id);
			if (!entry) return;
			sessions.delete(id);
			entry.pty.kill();
		},

		async capture(id, lines) {
			const text = entryFor(id).ring.toString("utf8").replaceAll("\r\n", "\n");
			return text.split("\n").slice(-lines).join("\n");
		},

		// The mock's sessions run on this machine: the real script runs here, with no ssh in between.
		async storePaste({ name, size, stream, signal }) {
			return driveScript(
				localScript(pasteArgs("store", name, size), options.env),
				{ stream, signal },
			);
		},

		// The same for the VS Code server's scripts.
		async runScript(run) {
			// a saved server's VS Code is answered, not run: the real scripts would act on this computer
			if (run.savedServer && isVsCodeScript(run.script)) {
				const server = await reach(run.target, true);
				if (!server)
					throw new NeoError("INVALID", "Only a saved server takes this");
				return mockVsCodeScript(server.address, run.script);
			}
			const address = await savedServerOf(run.target, run.savedServer);
			if (address !== undefined) return claudeOnServer.script(address, run);
			const { script, args, stdin, timeoutMs, signal, onLine } = run;
			return collectScript(
				spawnChild("/bin/sh", ["-c", script, "neo-script", ...(args ?? [])], {
					stdio: ["pipe", "pipe", "pipe"],
					env: options.env ?? process.env,
				}),
				{ stdin, timeoutMs, signal, onLine },
			);
		},

		// The same for the Claude transcript reader: the real script runs here, under the HOME of `options.env`.
		async readClaudeTranscript(read) {
			checkClaudeRead(read);
			const address = await savedServerOf(read.target, read.savedServer);
			if (address !== undefined) return claudeOnServer.read(address, read);
			const result = await collectBytes(
				spawnChild(
					"/bin/sh",
					["-c", CLAUDE_READ_SCRIPT, "neo-script", ...claudeReadArgs(read)],
					{ stdio: ["pipe", "pipe", "pipe"], env: options.env ?? process.env },
				),
				{
					maxBytes: read.maxBytes,
					timeoutMs: read.timeoutMs ?? CLAUDE_READ_TIMEOUT_MS,
					signal: read.signal,
				},
			);
			return parseClaudeRead(result.code, result.stdout);
		},

		// The mock's machines are this machine: the "forward" is a small relay between two unix sockets of it, made the way
		// ssh makes it (an old file replaced, mode 0660), so the VS Code service works in dev mode and in tests.
		async openTunnel({ target, localSocket, remoteSocket, savedServer }) {
			for (const path of [localSocket, remoteSocket]) {
				if (!SOCKET_PATH.test(path) || path.length > SOCKET_PATH_MAX)
					throw new Error("not a socket path");
			}
			await savedServerOf(target, savedServer);
			await rm(localSocket, { force: true });
			const open = new Set<Socket>();
			let said = "";
			let channels = 0;
			const server = createServer((client) => {
				const keyOptions =
					typeof options.keyOptions === "function"
						? options.keyOptions()
						: (options.keyOptions ?? TERMINAL_KEY_OPTIONS);
				if (!keyAllowsForwarding(keyOptions)) {
					// What ssh (LogLevel INFO) prints when sshd refuses the stream-local channel: ssh stays up. A missing socket reads the same.
					if (said.length < 8192)
						said += `channel ${channels++}: open failed: connect failed: open failed\n`;
					client.destroy();
					return;
				}
				const upstream = connect(remoteSocket);
				open.add(client);
				open.add(upstream);
				client.pipe(upstream).pipe(client);
				const drop = () => {
					client.destroy();
					upstream.destroy();
					open.delete(client);
					open.delete(upstream);
				};
				client.on("error", drop);
				upstream.on("error", drop);
				client.on("close", drop);
				upstream.on("close", drop);
			});
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(localSocket, () => resolve());
			});
			await chmod(localSocket, 0o660);
			const listeners: Array<(code: number | null, stderr: string) => void> =
				[];
			let ended = false;
			const finish = () => {
				if (ended) return;
				ended = true;
				for (const socket of open) socket.destroy();
				server.close();
				void rm(localSocket, { force: true });
				for (const cb of listeners.splice(0)) cb(null, said);
			};
			server.once("error", finish);
			return {
				close: finish,
				onExit(cb) {
					if (ended) cb(null, said);
					else listeners.push(cb);
				},
				stderr: () => said,
			};
		},

		// The reverse forward of the mock: a relay that listens at `remoteSocket` (an old file replaced, mode 0600, as sshd
		// makes it for the login user) and pipes each connection to `localSocket`. It refuses connections the way a key
		// without `port-forwarding` does.
		async openReverseTunnel({ remoteSocket, localSocket }) {
			for (const path of [localSocket, remoteSocket]) {
				if (!SOCKET_PATH.test(path) || path.length > SOCKET_PATH_MAX)
					throw new Error("not a socket path");
			}
			if (localSocket === remoteSocket) throw new Error("not a socket path");
			const keyAtOpen =
				typeof options.keyOptions === "function"
					? options.keyOptions()
					: (options.keyOptions ?? TERMINAL_KEY_OPTIONS);
			if (!keyAllowsForwarding(keyAtOpen)) {
				// sshd refuses the forward request of a key without `port-forwarding`: no socket is made and `ssh -N -R` (with
				// ExitOnForwardFailure) ends at once
				const refused = `Error: remote port forwarding failed for listen path ${remoteSocket}: administratively prohibited\n`;
				return {
					close: () => {},
					onExit(cb) {
						cb(255, refused);
					},
					stderr: () => refused,
				};
			}
			await rm(remoteSocket, { force: true });
			const open = new Set<Socket>();
			let said = "";
			let channels = 0;
			const server = createServer((client) => {
				const keyOptions =
					typeof options.keyOptions === "function"
						? options.keyOptions()
						: (options.keyOptions ?? TERMINAL_KEY_OPTIONS);
				if (!keyAllowsForwarding(keyOptions)) {
					if (said.length < 8192)
						said += `channel ${channels++}: open failed: administratively prohibited\n`;
					client.destroy();
					return;
				}
				const upstream = connect(localSocket);
				open.add(client);
				open.add(upstream);
				client.pipe(upstream);
				upstream.pipe(client);
				const drop = () => {
					client.destroy();
					upstream.destroy();
					open.delete(client);
					open.delete(upstream);
				};
				client.on("error", drop);
				upstream.on("error", drop);
				client.on("close", drop);
				upstream.on("close", drop);
			});
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(remoteSocket, () => resolve());
			});
			await chmod(remoteSocket, 0o600);
			const listeners: Array<(code: number | null, stderr: string) => void> =
				[];
			let ended = false;
			const finish = () => {
				if (ended) return;
				ended = true;
				for (const socket of open) socket.destroy();
				server.close();
				void rm(remoteSocket, { force: true });
				for (const cb of listeners.splice(0)) cb(null, said);
			};
			server.once("error", finish);
			return {
				close: finish,
				onExit(cb) {
					if (ended) cb(null, said);
					else listeners.push(cb);
				},
				stderr: () => said,
			};
		},

		async paneCwd(id) {
			return sessions.get(id)?.cwd ?? null;
		},

		async openSftp(target) {
			const server = await reach(target, true);
			if (!server)
				throw new NeoError(
					"INVALID",
					"Only a saved server has files over SFTP",
				);
			const fake = createFakeSftpServer({
				root: await serverFolder(server.address),
				home: MOCK_SERVER_HOME,
			});
			const exited = new Promise<RemoteExit>((resolve) => {
				fake.io.stdout.once("close", () => resolve({ code: 0, stderr: "" }));
			});
			return { ...fake.io, exited, kill: () => fake.close() };
		},

		async spawnServerScript({ target, script, args }) {
			const server = await reach(target, true);
			if (!server)
				throw new NeoError("INVALID", "Only a saved server takes this");
			return claudeOnServer.spawn(server.address, script, args);
		},

		async removePaste(_target, name) {
			await driveScript(
				localScript(pasteArgs("remove", name), options.env),
				{},
			);
		},

		async sweepPaste() {
			await driveScript(localScript(pasteArgs("sweep"), options.env), {});
		},

		// The mock's "machines" are this machine: the command runs here, with no ssh in between.
		async spawnRemote({ command }) {
			const [file, ...args] = command;
			if (!file) throw new Error("no command");
			const child = spawnChild(file, args, {
				stdio: ["pipe", "pipe", "pipe"],
				env: options.env ?? process.env,
			});
			let stderr = "";
			child.stderr?.on("data", (chunk: Buffer) => {
				if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
			});
			child.stdin?.on("error", () => {});
			const exited = new Promise<RemoteExit>((resolve) => {
				child.once("error", (error) =>
					resolve({
						code: 127,
						stderr: error.message,
					}),
				);
				child.once("close", (code) => resolve({ code, stderr }));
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
	};
}

function localScript(args: string[], env?: NodeJS.ProcessEnv): ChildProcess {
	return spawnChild("/bin/sh", ["-c", PASTE_SCRIPT, ...args], {
		stdio: ["pipe", "pipe", "pipe"],
		env: env ?? process.env,
	});
}
