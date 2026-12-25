import { type ChildProcess, spawn } from "node:child_process";
import { NeoError } from "@neo/shared";
import { SPLIT_AUTHORIZED_KEYS } from "../authorized-keys.js";
import { remoteCommand } from "../quote.js";
import { loginGates } from "./login-gate.js";
import { endSsh, runSsh } from "./run-ssh.js";
import {
	askedOf,
	callAsLoginCheck,
	checkHostKey,
	checkServerHop,
	checkServerPlace,
	closedAfterTyped,
	EXPIRED_PASSWORD,
	execServerSsh,
	failureIn,
	guardedEndpoint,
	guardedHop,
	hopFiles,
	knownHostsLine,
	type LoginRefusal,
	makeConnectionFolder,
	makeServerSshFiles,
	NO_ANSWER,
	noteSshEnded,
	passServerLogin,
	renderConfig,
	type ServerEndpoint,
	type ServerHop,
	type ServerPlace,
	type ServerSignIn,
	ServerSignInError,
	type ServerSshDeps,
	type ServerSshOptions,
	serverFailureText,
	serverSshArgs,
	serverSshEnv,
	silentAfterTyped,
	sshFailureOf,
	TypedPasswordError,
} from "./server-ssh.js";
import { RemoteError } from "./types.js";

// Getting neod's key onto a saved server, testing the server, and taking the key off again (design D5, S1a.3). The key line is
// `restrict,pty <key> neod-<id>`: `restrict` turns off forwarding, X11, the agent and `~/.ssh/rc`; `pty` gives the terminal back.
// The password of the install reaches ssh over the askpass channel, once (D5b); it is never in argv or the environment.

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
 * The options while "VS Code" is switched on for the server: also the forward neod reaches its VS Code server by. sshd has no
 * narrower grant for a unix socket, so this allows port forwarding with the key.
 */
export const SERVER_FORWARD_KEY_OPTIONS = `${SERVER_KEY_OPTIONS},port-forwarding`;

/**
 * Runs on the server as its user, started as `sh -c <script> neo-key <type base64> <comment> [forward]`: the data arrives as
 * positional parameters, so nothing of it is parsed as shell. With `forward` the line also allows port forwarding. Idempotent: lines that end in the comment are replaced, every other line stays;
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
	'if [ "${3:-}" = forward ]; then',
	`printf '%s\\n' "${SERVER_FORWARD_KEY_OPTIONS} $key $comment" >> "$tmp"`,
	"else",
	`printf '%s\\n' "${SERVER_KEY_OPTIONS} $key $comment" >> "$tmp"`,
	"fi",
	'chmod 600 "$tmp"',
	'mv "$tmp" "$file"',
	"echo neod-key:ok",
].join("\n");

/**
 * Sets only the options of neod's line (the one that ends in the comment): `sh -c <script> neo-key <comment> <forward|plain>`.
 * It never adds a line and keeps the key that stands there. `neod-key:ok`, `neod-key:absent` (no line of neod's),
 * `neod-key:link` (the file is a link) or `neod-key:edited` (neod's line has other options than neod writes: somebody changed
 * it, and it stays). Every other line stays.
 */
export const KEY_FORWARDING_SCRIPT = [
	"set -e",
	"umask 077",
	'comment="$1"; file="$HOME/.ssh/authorized_keys"',
	`case \${2:-} in forward) opts=${SERVER_FORWARD_KEY_OPTIONS} ;; plain) opts=${SERVER_KEY_OPTIONS} ;; *) exit 64 ;; esac`,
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
	`written='^${SERVER_KEY_OPTIONS}(,port-forwarding)? (ssh-|ecdsa-)'`,
	'other=0; LC_ALL=C grep -a -v -q -E "$written" "$mine" || other=$?',
	'if [ "$other" -eq 0 ]; then echo neod-key:edited; exit 0; fi',
	'[ "$other" -eq 1 ] || exit 1',
	'LC_ALL=C sed -E "s/^restrict,pty(,port-forwarding)? /$opts /" "$mine" >> "$tmp"',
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

export interface InstallServerKeyOptions extends ServerSshOptions {
	/** The server (its host key is the pin, strictly) and its jump host (pinned, with its key or its saved password). */
	target: ServerPlace & { hostKey: string; jump?: ServerHop };
	/** What the owner calls the server (for the sentences); the address when missing. */
	name?: string;
	jumpName?: string;
	/**
	 * The account's password: handed to ssh over the askpass channel, once, and not kept. One the owner just typed is a string.
	 * A saved one comes as its getter with its login gate: it is then tried, gated and reported like every login with it.
	 */
	password: string | { saved: () => string | null; gate: string };
	/** `<type> <base64>` of the public key, optionally followed by a comment. */
	publicKeyLine: string;
	/** `neod-<id>`: how neod finds its line again. */
	comment: string;
	/** "VS Code" is on for the server: the line also allows port forwarding. */
	forwarding?: true;
	/** Runs ssh (`runSsh`). */
	exec?: ServerSshDeps["exec"];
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

/** A saved password of the account that was refused: shut and told, once (the login check may have done both already). */
function markRefused(
	options: ServerSshOptions,
	gate: string,
	refusal: LoginRefusal,
): void {
	if (!(options.gates ?? loginGates).refuse(gate, refusal)) return;
	try {
		options.report?.({
			hop: "dest",
			result: "refused",
			reason: refusal.reason,
		});
	} catch {
		// the gate holds either way
	}
}

/**
 * Logs in once with the password and puts neod's key into the account's `authorized_keys`. The password goes to ssh over the
 * askpass channel, under the same prompt rules as a saved one: a second question means it was wrong (it is not sent twice), and
 * any other question is not answered. A changed host key is refused before the password is asked for. Nothing of the password is
 * in the files, the arguments, the environment or the thrown messages.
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
	const typed = typeof password === "string" ? password : null;
	if (typed !== null) {
		if (Buffer.byteLength(typed) > PASSWORD_MAX_BYTES || /[\r\n]/.test(typed))
			throw new NeoError(
				"INVALID",
				"A password can have up to 1023 bytes and no line break.",
			);
		if (typed === "" || /\p{Cc}/u.test(typed))
			throw new NeoError("INVALID", "Not a valid password");
	}
	const key = checkedKey(options.publicKeyLine, options.comment);
	const name = options.name ?? place.address;
	const remote = remoteCommand(
		"sh",
		"-c",
		KEY_INSTALL_SCRIPT,
		"neo-key",
		key,
		options.comment,
		...(options.forwarding ? ["forward"] : []),
	);
	// a typed password is for this one call: its hop has no gate and no stored sign-in
	const signIn: Extract<ServerSignIn, { kind: "password" }> =
		typeof password === "string"
			? { kind: "password", password: () => password, gate: "key-install" }
			: { kind: "password", password: password.saved, gate: password.gate };
	/** The account's hop as the gates see it. */
	const account = typed !== null ? place : { ...place, signIn };
	const words = {
		name,
		address: place.address,
		port: place.port,
		user: place.user,
		jumpName: options.jumpName,
		jumpUser: jump?.user,
	};
	const call = async () => {
		const guarded = jump ? guardedHop(jump, options.gates) : undefined;
		const files = await makeConnectionFolder(
			options.baseDir,
			(dir) => [
				{ name: "known_hosts", content: knownHostsLine(place, hostKey) },
				...(guarded ? hopFiles("jump.", guarded) : []),
				{
					name: "config",
					content: renderConfig({
						dir,
						dest: { place, hostKey, mode: "password" },
						jump: guarded,
					}),
				},
			],
			{
				dest: {
					place,
					// a saved password that was refused meanwhile is not handed out
					password:
						typed !== null
							? signIn.password
							: () =>
									(options.gates ?? loginGates).refused(signIn.gate)
										? null
										: signIn.password(),
					...(typed === null ? { gate: signIn.gate } : {}),
				},
				jump: guarded ? askedOf(guarded) : undefined,
			},
			options,
		);
		try {
			const result = await execServerSsh(
				files,
				serverSshArgs(files, { tty: false, remote }),
				{ exec: options.exec ?? runSsh },
				{ timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS },
			);
			return { files, result };
		} finally {
			await files.dispose().catch(() => undefined);
		}
	};
	// gated: the saved passwords (the jump host's, and the account's when it is one); a typed one has no gate
	const { files, result } = await callAsLoginCheck(
		{ dest: account, ...(jump ? { jump } : {}) },
		options,
		call,
		(stdout) => stdout.includes("neod-key:"),
	).catch((error: unknown) => {
		throw error instanceof RemoteError
			? serverFailureText(error, words)
			: error;
	});
	// looked for in what ssh printed as it is: a password that is part of a marker must not hide it
	const said = (marker: string) => result.stdout.includes(marker);
	// judged with the account's password on its hop, typed or saved: a typed one has no gate to judge the ending
	const failure = failureIn(
		result.stderr,
		{ dest: { ...place, signIn }, jump },
		files,
		result.code === -1 && result.stdout === "",
	);
	// what neod's script says counts only after a login ssh marked
	const ran = !(failure instanceof ServerSignInError) && result.code === 0;
	if (ran && said("neod-key:ok")) return;
	if (ran && said("neod-key:link"))
		throw new NeoError(
			"CONFLICT",
			`${linkedFile(place.user, name)} Add neod's key to that file yourself (Servers › ${name} › Sign-in).`,
		);
	const told = () => serverFailureText(failure, words);
	if (failure instanceof ServerSignInError) {
		const { refusal, hop } = failure;
		if (hop === "dest" && refusal !== "changed" && typed === null)
			markRefused(options, signIn.gate, refusal);
		if (hop === "dest" && refusal !== "changed" && typed !== null) {
			if (refusal.reason === "password")
				throw new TypedPasswordError("INVALID", WRONG_PASSWORD);
			if (refusal.reason === "not-offered")
				throw new NeoError(
					"INVALID",
					`${name} does not accept passwords for ${place.user}. Sign in with a key.`,
				);
			if (refusal.reason === "closed") throw closedAfterTyped(name);
			if (refusal.reason === "silent") throw silentAfterTyped(name);
		}
		throw told();
	}
	if (failure.kind === "host-key-changed" || failure.hop === "jump")
		throw told();
	if (result.code === -1)
		throw new NeoError("UNAVAILABLE", `${name} did not answer in time`);
	if (failure.kind === "unreachable") throw told();
	// no login check has said this: a typed password has none, and a saved one may have had its check before
	if (result.code !== 0 && EXPIRED_PASSWORD.test(result.stderr)) {
		if (typed === null) markRefused(options, signIn.gate, { reason: "change" });
		throw serverFailureText(
			new ServerSignInError("dest", { reason: "change" }),
			words,
		);
	}
	throw new NeoError("INTERNAL", "The key could not be installed");
}

// ---- Test and removal --------------------------------------------------------------------------------------------------------

const hopsOf = (ep: ServerEndpoint) => ({
	dest: ep,
	...(ep.jump ? { jump: ep.jump } : {}),
});

/** The files of one ssh to a saved server; a password that was refused meanwhile is not handed out. */
const filesFor = (ep: ServerEndpoint, deps: ServerSshDeps) =>
	makeServerSshFiles(guardedEndpoint(ep, deps.gates), deps.baseDir, deps);

/**
 * One command as the account over ssh, with the sign-in of the endpoint; ssh itself failing (exit 255, or a saved password that
 * was not accepted) throws a classified `RemoteError`. `checks`: with a saved password this command is its own login check, and
 * otherwise one runs before it.
 */
async function signedInCommand(
	ep: ServerEndpoint,
	script: string,
	args: string[],
	deps: ServerSshDeps,
	/** What this command prints when it ran; missing: it is not the login check. */
	checks?: string,
): Promise<{
	code: number;
	stdout: string;
	/** What of the server's words may be shown or kept: it can send a password back. */
	shown(text: string): string;
}> {
	const call = async () => {
		const files = await filesFor(ep, deps);
		try {
			const remote = remoteCommand("sh", "-c", script, "neo-server", ...args);
			const result = await execServerSsh(
				files,
				serverSshArgs(files, { tty: false, remote }),
				deps,
			);
			return { files, result };
		} finally {
			await files.dispose().catch(() => undefined);
		}
	};
	let run: Awaited<ReturnType<typeof call>>;
	let noted: ServerSignInError | undefined;
	if (checks === undefined) {
		await passServerLogin(ep, deps);
		run = await call();
		noted = noteSshEnded(hopsOf(ep), deps, run.files, {
			...run.result,
			stopped: run.result.code === -1 && run.result.stdout === "",
		});
	} else
		run = await callAsLoginCheck(hopsOf(ep), deps, call, (stdout) =>
			stdout.includes(checks),
		);
	const { files, result } = run;
	const failure = noted ?? sshFailureOf(hopsOf(ep), files, result);
	if (failure) throw failure;
	// only a call with a saved password comes back when it was ended
	if (result.code === -1) throw new RemoteError("failed", NO_ANSWER, "dest");
	return { ...result, shown: (text) => files.askpass?.scrub(text) ?? text };
}

export interface ServerFacts {
	/** `Linux 6.12.0` (`uname -sr`), printable characters only; null when it did not say. */
	system: string | null;
	tmux: boolean;
	sftp: boolean;
}

const printable = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?");

export interface ServerTestDeps extends ServerSshDeps {
	/**
	 * Starts a command with pipes (the sftp check feeds its standard input). Defaults to `child_process.spawn`. `env` is given
	 * with a saved password.
	 */
	spawnProcess?: (
		file: string,
		args: string[],
		env?: Record<string, string>,
	) => ChildProcess;
}

/**
 * Signs in and looks: the system, whether tmux is there (one command with markers), and whether the SFTP subsystem answers (a
 * second call that sends the version request and reads the version packet). Throws a `RemoteError` when ssh fails; a refused
 * first call is the last one (and is the login check of a saved password, so a password being tried is sent once).
 */
export async function testServer(
	ep: ServerEndpoint,
	deps: ServerTestDeps,
): Promise<ServerFacts> {
	const result = await signedInCommand(
		ep,
		SERVER_TEST_SCRIPT,
		[],
		deps,
		"neod-test:",
	);
	if (!/^neod-test:done$/m.test(result.stdout))
		throw new RemoteError(
			"failed",
			"the shell did not run neod's test",
			"dest",
		);
	const system = /^neod-test:system=(.*)$/m.exec(result.stdout)?.[1]?.trim();
	return {
		// twice: what is not printable becomes "?", which a password may hold
		system: system
			? result.shown(printable(result.shown(system))).slice(0, 80)
			: null,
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
	await passServerLogin(ep, deps);
	const files = await filesFor(ep, deps);
	let child: ChildProcess | undefined;
	try {
		const spawnProcess =
			deps.spawnProcess ??
			((file: string, args: string[], env?: Record<string, string>) =>
				spawn(file, args, {
					stdio: ["pipe", "pipe", "pipe"],
					env: env ?? { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				}));
		const args = serverSshArgs(files, { subsystem: "sftp" });
		const env = serverSshEnv(files);
		const started = env
			? spawnProcess("ssh", args, env)
			: spawnProcess("ssh", args);
		child = started;
		files.askpass?.started(started.pid, () => endSsh(started));
		let stderr = "";
		let code: number | null = null;
		let heard = false;
		const answered = await new Promise<boolean>((resolve) => {
			let received = Buffer.alloc(0);
			const done = (answer: boolean) => {
				over = true;
				clearTimeout(timer);
				resolve(answer);
			};
			let timer: ReturnType<typeof setTimeout> | undefined;
			let over = false;
			// with a saved password the time counts from the login, which has a limit of its own
			const arm = () => {
				if (!over) timer = setTimeout(() => done(false), SFTP_TIMEOUT_MS);
			};
			const signedIn = files.askpass?.signedIn;
			if (signedIn) void signedIn.then(arm);
			else arm();
			started.stdin?.on("error", () => {});
			started.stderr?.on("data", (chunk: Buffer) => {
				if (stderr.length < 8192) stderr += chunk.toString("utf8");
			});
			started.stdout?.on("data", (chunk: Buffer) => {
				heard = true;
				received = Buffer.concat([received, chunk]);
				if (received.length < 9) return;
				// length (4), type 2 = VERSION (1), version (4): a small packet of the type asked for
				const length = received.readUInt32BE(0);
				done(length >= 5 && length <= 4096 && received[4] === 2);
			});
			started.once("error", () => done(false));
			started.once("close", (status) => {
				code = typeof status === "number" ? status : null;
				done(false);
			});
			started.stdin?.write(SFTP_INIT);
		});
		const noted = noteSshEnded(hopsOf(ep), deps, files, {
			code,
			stderr,
			// still running and silent: neod stops it now
			stopped: code === null && !heard,
		});
		// a sign-in that was refused is that, not a server without SFTP
		const refused =
			noted ?? sshFailureOf(hopsOf(ep), files, { code: null, stderr });
		if (!answered && refused) throw refused;
		return answered;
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
	const result = await signedInCommand(ep, KEY_REMOVE_SCRIPT, [comment], deps);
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

/** What a change of the options of neod's line came to (`KEY_FORWARDING_SCRIPT`). */
export type KeyForwardingOutcome = "changed" | "absent" | "link" | "edited";

/**
 * Sets whether neod's line in the account's `authorized_keys` allows port forwarding, over the connection's own sign-in. Only
 * the options of a line neod wrote change; no line is added or removed.
 */
export async function setServerKeyForwarding(
	ep: ServerEndpoint,
	comment: string,
	forwarding: boolean,
	deps: ServerSshDeps,
): Promise<KeyForwardingOutcome> {
	if (!KEY_COMMENT.test(comment))
		throw new NeoError("INVALID", "The key cannot be used");
	const result = await signedInCommand(
		ep,
		KEY_FORWARDING_SCRIPT,
		[comment, forwarding ? "forward" : "plain"],
		deps,
	);
	const answer = /^neod-key:(ok|absent|link|edited)$/m.exec(result.stdout)?.[1];
	if (result.code !== 0 || !answer)
		throw new RemoteError("failed", "the key could not be changed", "dest");
	return answer === "ok" ? "changed" : (answer as KeyForwardingOutcome);
}
