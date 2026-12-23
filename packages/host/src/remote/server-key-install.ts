import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { SPLIT_AUTHORIZED_KEYS } from "../authorized-keys.js";
import { runWithPassword } from "../pty-password.js";
import type { SpawnTextPty } from "../pty-text.js";
import { spawnTextPty } from "../pty-text.js";
import { remoteCommand } from "../quote.js";
import {
	checkHostKey,
	checkServerHop,
	checkServerPlace,
	classifyServerFailure,
	hopFiles,
	knownHostsLine,
	makeServerFolder,
	makeServerSshFiles,
	renderConfig,
	type ServerEndpoint,
	type ServerHop,
	type ServerPlace,
	type ServerSshDeps,
	serverFailureText,
	serverSshArgs,
} from "./server-ssh.js";
import { RemoteError } from "./types.js";

// Getting neod's key onto a saved server, testing the server, and taking the key off again (design D5, S1a.3). The key line is
// `restrict,pty <key> neod-<id>`: `restrict` turns off forwarding, X11, the agent and `~/.ssh/rc`; `pty` gives the terminal back.
// The password of the install is typed into ssh's own prompt, once (`runWithPassword`); it is never in argv or the environment.

/** `<type> <base64>`: nothing a shell or an authorized_keys option parser could take for more. */
const PUBLIC_KEY =
	/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]{16,8192}={0,3}$/;
/** The comment that lets neod find its own line again. */
const KEY_COMMENT = /^neod-[A-Za-z0-9_-]{1,64}$/;
/** What a whole key line (with a comment) may be made of: no quote, `$`, backtick, backslash or control character. */
const KEY_LINE_CHARS = /^[A-Za-z0-9+/=@._ -]+$/;
const DEFAULT_TIMEOUT_MS = 30_000;
const SFTP_TIMEOUT_MS = 10_000;
/** ssh reads this much of an answer and cuts the rest, so a longer password would read as a wrong one. */
const PASSWORD_MAX_BYTES = 1023;
const WRONG_PASSWORD = "Wrong user or password.";

/** The options of neod's line in `authorized_keys`, exactly these. */
export const SERVER_KEY_OPTIONS = "restrict,pty";

/**
 * Runs on the server as its user, started as `sh -c <script> neo-key <type base64> <comment>`: the data arrives as positional
 * parameters, so nothing of it is parsed as shell. Idempotent: lines that end in the comment are replaced, every other line stays;
 * the file is replaced in one `mv` of a temporary file (0600).
 */
export const KEY_INSTALL_SCRIPT = [
	"set -e",
	"umask 077",
	'key="$1"; comment="$2"; file="$HOME/.ssh/authorized_keys"',
	'mkdir -p "$HOME/.ssh"',
	// `mv` onto a link would leave a frozen copy where the link was, and writing through it may change a list others use
	'if [ -L "$file" ]; then echo neod-key:link; exit 0; fi',
	'touch "$file"',
	'tmp="$file.neod.$$"; mine="$file.neod-own.$$"; own=" $comment""[[:space:]]*\\$"',
	'trap \'rm -f "$tmp" "$mine"\' EXIT',
	...SPLIT_AUTHORIZED_KEYS,
	`printf '%s\\n' "${SERVER_KEY_OPTIONS} $key $comment" >> "$tmp"`,
	'chmod 600 "$tmp"',
	'mv "$tmp" "$file"',
	"echo neod-key:ok",
].join("\n");

/**
 * Takes neod's line (the one that ends in the comment) out; `neod-key:removed` or `neod-key:absent`. Every other line stays.
 * A linked file is not changed: `neod-key:link` when neod's line is in it.
 */
export const KEY_REMOVE_SCRIPT = [
	"set -e",
	"umask 077",
	'comment="$1"; file="$HOME/.ssh/authorized_keys"',
	'if [ ! -f "$file" ]; then echo neod-key:absent; exit 0; fi',
	'own=" $comment""[[:space:]]*\\$"',
	'if [ -L "$file" ]; then',
	'found=0; LC_ALL=C grep -a -q "$own" "$file" || found=$?',
	'if [ "$found" -eq 0 ]; then echo neod-key:link; exit 0; fi',
	'[ "$found" -eq 1 ] || exit 1',
	"echo neod-key:absent; exit 0",
	"fi",
	'tmp="$file.neod.$$"; mine="$file.neod-own.$$"',
	'trap \'rm -f "$tmp" "$mine"\' EXIT',
	...SPLIT_AUTHORIZED_KEYS,
	'if [ ! -s "$mine" ]; then echo neod-key:absent; exit 0; fi',
	'chmod 600 "$tmp"',
	'mv "$tmp" "$file"',
	"echo neod-key:removed",
].join("\n");

/** What neod asks of a server to test it: the system and whether tmux is on the PATH of a command. Markers, because a shell may print more. */
export const SERVER_TEST_SCRIPT = [
	"printf 'neod-test:system=%s\\n' \"$(uname -sr 2>/dev/null | head -n 1)\"",
	"if command -v tmux >/dev/null 2>&1; then echo neod-test:tmux=yes; else echo neod-test:tmux=no; fi",
	"echo neod-test:done",
].join("\n");

export interface InstallServerKeyOptions {
	/** The server (its host key is the pin, strictly) and its jump host (key login, pinned). */
	target: ServerPlace & { hostKey: string; jump?: ServerHop };
	/** What the owner calls the server (for the sentences); the address when missing. */
	name?: string;
	jumpName?: string;
	/** The account's password: typed into ssh's prompt once, never kept. */
	password: string;
	/** `<type> <base64>` of the public key, optionally followed by a comment. */
	publicKeyLine: string;
	/** `neod-<id>`: how neod finds its line again. */
	comment: string;
	spawnPty?: SpawnTextPty;
	timeoutMs?: number;
	baseDir?: string;
}

/** The key of the options and nothing more: the first two fields, refused when the line has anything a script could take for more. */
function checkedKey(line: string, comment: string): string {
	const [type = "", blob = ""] = line.trim().split(/\s+/);
	if (
		!KEY_LINE_CHARS.test(line.trim()) ||
		!PUBLIC_KEY.test(`${type} ${blob}`) ||
		!KEY_COMMENT.test(comment)
	)
		throw new NeoError("INVALID", "The key cannot be used");
	return `${type} ${blob}`;
}

const linkedFile = (user: string, name: string): string =>
	`authorized_keys of ${user} on ${name} is a link to another file. neod did not change it.`;

/**
 * Logs in once with the password and puts neod's key into the account's `authorized_keys`. A second password prompt means the
 * password was wrong (it is not sent twice). A changed host key is refused before the password is sent. Nothing of the password
 * is in the files, the arguments, the environment or the thrown messages.
 */
export async function installServerKey(
	options: InstallServerKeyOptions,
): Promise<void> {
	const { target, password } = options;
	const place = checkServerPlace({
		address: target.address,
		port: target.port,
		user: target.user,
	});
	const hostKey = checkHostKey(target.hostKey);
	const jump = target.jump ? checkServerHop(target.jump) : undefined;
	if (
		Buffer.byteLength(password) > PASSWORD_MAX_BYTES ||
		/[\r\n]/.test(password)
	)
		throw new NeoError(
			"INVALID",
			"A password can have up to 1023 bytes and no line break.",
		);
	if (password === "" || /\p{Cc}/u.test(password))
		throw new NeoError("INVALID", "Not a valid password");
	const key = checkedKey(options.publicKeyLine, options.comment);
	const name = options.name ?? place.address;
	const remote = remoteCommand(
		"sh",
		"-c",
		KEY_INSTALL_SCRIPT,
		"neo-key",
		key,
		options.comment,
	);
	const folder = await makeServerFolder(options.baseDir, (dir) => [
		{ name: "known_hosts", content: knownHostsLine(place, hostKey) },
		...(jump ? hopFiles("jump.", jump) : []),
		{
			name: "config",
			content: renderConfig({
				dir,
				dest: { place, hostKey, mode: "password", key: false },
				jump,
			}),
		},
	]);
	try {
		const run = await runWithPassword({
			spawnPty: options.spawnPty ?? spawnTextPty,
			file: "ssh",
			args: serverSshArgs(
				{ configFile: join(folder.dir, "config") },
				{ tty: true, remote },
			),
			password,
			timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		});
		const { code, text, sawPrompt, rejected } = run;
		if (code === 0 && run.said("neod-key:ok")) return;
		if (code === 0 && run.said("neod-key:link"))
			throw new NeoError(
				"CONFLICT",
				`${linkedFile(place.user, name)} Add neod's key to that file yourself (Servers › ${name} › Sign-in).`,
			);
		if (rejected) throw new NeoError("INVALID", WRONG_PASSWORD);
		const failure = classifyServerFailure(text, {
			dest: place,
			jump,
		});
		const words = {
			name,
			address: place.address,
			port: place.port,
			user: place.user,
			jumpName: options.jumpName,
			jumpUser: jump?.user,
		};
		// The jump host logs in with its key only, so a prompt means it let neod through: without one, its failure is its own.
		if (
			failure.kind === "host-key-changed" ||
			(!sawPrompt && failure.hop === "jump")
		)
			throw serverFailureText(failure, words);
		if (code === null)
			throw new NeoError("UNAVAILABLE", `${name} did not answer in time`);
		if (/Permission denied/i.test(text))
			throw new NeoError(
				"INVALID",
				sawPrompt
					? WRONG_PASSWORD
					: `${name} does not accept passwords for ${place.user}. Sign in with a key.`,
			);
		if (failure.kind === "unreachable") throw serverFailureText(failure, words);
		throw new NeoError("INTERNAL", "The key could not be installed");
	} finally {
		await folder.dispose().catch(() => undefined);
	}
}

// ---- Test and removal --------------------------------------------------------------------------------------------------------

const hopsOf = (ep: ServerEndpoint) => ({
	dest: ep as ServerPlace,
	...(ep.jump ? { jump: ep.jump as ServerPlace } : {}),
});

/** One command as the account over ssh with neod's key; ssh itself failing (exit 255) throws a classified `RemoteError`. */
async function keyedCommand(
	ep: ServerEndpoint,
	script: string,
	args: string[],
	deps: ServerSshDeps,
): Promise<{ code: number; stdout: string }> {
	const files = await makeServerSshFiles(ep, deps.baseDir);
	try {
		const remote = remoteCommand("sh", "-c", script, "neo-server", ...args);
		const result = await deps.exec(
			"ssh",
			serverSshArgs(files, { tty: false, remote }),
		);
		if (result.code === 255)
			throw classifyServerFailure(result.stderr, hopsOf(ep));
		return result;
	} finally {
		await files.dispose().catch(() => undefined);
	}
}

export interface ServerFacts {
	/** `Linux 6.12.0` (`uname -sr`), printable characters only; null when it did not say. */
	system: string | null;
	tmux: boolean;
	sftp: boolean;
}

const printable = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?");

export interface ServerTestDeps extends ServerSshDeps {
	/** Starts a command with pipes (the sftp check feeds its standard input). Defaults to `child_process.spawn`. */
	spawnProcess?: (file: string, args: string[]) => ChildProcess;
}

/**
 * Logs in with neod's key and looks: the system, whether tmux is there (one command with markers), and whether the SFTP subsystem
 * answers (a second call that sends the version request and reads the version packet). Throws a `RemoteError` when ssh fails.
 */
export async function testServer(
	ep: ServerEndpoint,
	deps: ServerTestDeps,
): Promise<ServerFacts> {
	const result = await keyedCommand(ep, SERVER_TEST_SCRIPT, [], deps);
	if (!/^neod-test:done$/m.test(result.stdout))
		throw new RemoteError(
			"failed",
			"the shell did not run neod's test",
			"dest",
		);
	const system = /^neod-test:system=(.*)$/m.exec(result.stdout)?.[1]?.trim();
	return {
		system: system ? printable(system).slice(0, 80) : null,
		tmux: /^neod-test:tmux=yes$/m.test(result.stdout),
		sftp: await sftpAnswers(ep, deps),
	};
}

/** The SFTP version request (`INIT`, version 3) as it goes on the wire. */
const SFTP_INIT = Buffer.from([0, 0, 0, 5, 1, 0, 0, 0, 3]);

/** Whether the subsystem answers an `INIT` with a `VERSION` packet. Anything else, or no answer in time, is no. */
async function sftpAnswers(
	ep: ServerEndpoint,
	deps: ServerTestDeps,
): Promise<boolean> {
	const files = await makeServerSshFiles(ep, deps.baseDir);
	let child: ChildProcess | undefined;
	try {
		const spawnProcess =
			deps.spawnProcess ??
			((file: string, args: string[]) =>
				spawn(file, args, {
					stdio: ["pipe", "pipe", "pipe"],
					env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				}));
		const started = spawnProcess(
			"ssh",
			serverSshArgs(files, { subsystem: "sftp" }),
		);
		child = started;
		return await new Promise<boolean>((resolve) => {
			let received = Buffer.alloc(0);
			const done = (answer: boolean) => {
				clearTimeout(timer);
				resolve(answer);
			};
			const timer = setTimeout(() => done(false), SFTP_TIMEOUT_MS);
			started.stdin?.on("error", () => {});
			started.stderr?.on("data", () => {});
			started.stdout?.on("data", (chunk: Buffer) => {
				received = Buffer.concat([received, chunk]);
				if (received.length < 9) return;
				// length (4), type 2 = VERSION (1), version (4): a small packet of the type asked for
				const length = received.readUInt32BE(0);
				done(length >= 5 && length <= 4096 && received[4] === 2);
			});
			started.once("error", () => done(false));
			started.once("close", () => done(false));
			started.stdin?.write(SFTP_INIT);
		});
	} finally {
		child?.stdin?.destroy();
		child?.kill();
		await files.dispose().catch(() => undefined);
	}
}

/**
 * Takes neod's line (the one ending in the comment) out of the account's `authorized_keys`, over neod's key. Best effort for the
 * caller: a key that no longer works throws the classified failure.
 */
export async function removeServerKey(
	ep: ServerEndpoint,
	comment: string,
	deps: ServerSshDeps,
): Promise<"removed" | "absent"> {
	if (!KEY_COMMENT.test(comment))
		throw new NeoError("INVALID", "The key cannot be used");
	const result = await keyedCommand(ep, KEY_REMOVE_SCRIPT, [comment], deps);
	const answer = /^neod-key:(removed|absent|link)$/m.exec(result.stdout)?.[1];
	if (result.code === 0 && answer === "link")
		throw new NeoError(
			"CONFLICT",
			`${linkedFile(ep.user, ep.address)} Remove the line that ends in ${comment} from that file yourself.`,
		);
	if (result.code !== 0 || !answer)
		throw new RemoteError("failed", "the key could not be removed", "dest");
	return answer as "removed" | "absent";
}
