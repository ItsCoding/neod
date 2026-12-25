import { StringDecoder } from "node:string_decoder";
import { parseStartFailure } from "./config.js";
import {
	type ConversionCheckDeps,
	conversionProblems,
} from "./conversion-check.js";
import {
	type ConversionExemptDeps,
	conversionExempt,
} from "./conversion-exempt.js";
import type { OpenRequest, OpenResponse } from "./open.js";
import type { RecoveryDeps } from "./recovery-cli.js";
import {
	runHeaderBackup,
	runPasswd,
	runRecoveryKit,
	runRestoreHeader,
} from "./recovery-cli.js";

// `sudo neo-unlock`: the console and SSH way to open the encrypted state volume (docs/superpowers/specs/2026-11-26-state-
// encryption-design.md, 3). It asks for the password on the terminal without echo and sends it to the same root socket as the
// lock page. The password is read into one variable, sent as one JSON line over the unix socket, and never printed, logged,
// put in argv or the environment.

export const EXIT_OK = 0;
export const EXIT_USAGE = 1;
export const EXIT_WRONG = 2;
export const EXIT_FAILED = 3;

export interface CliDeps {
	/** Whether this process runs as root. */
	isRoot: () => boolean;
	/** Whether stdin is a terminal. */
	stdinIsTty: boolean;
	/** The password from the terminal, typed without echo (the prompt is written by this function). */
	readSecretTty: (prompt: string) => Promise<string>;
	/** Called after the last password prompt of a command (until then the echo stays off, see secretPrompts). */
	echoOn?: () => void;
	/** All of stdin (the QEMU harness: `--stdin`). */
	readStdin: () => Promise<string>;
	send: (req: OpenRequest) => Promise<OpenResponse>;
	env: Record<string, string | undefined>;
	/** The terminal this process runs on (`/dev/pts/3`, `/dev/tty1`), if any. */
	ttyName: string | null;
	out: (line: string) => void;
	err: (line: string) => void;
	/** Whether /dev/mapper/neo-state exists. */
	deviceOpen: () => Promise<boolean>;
	/** Whether the volume is mounted on /srv/neo-state with every bind up (the state is usable, not only unlocked). Absent: not asked. */
	stateBound?: () => Promise<boolean>;
	/** `systemctl is-active <unit>` as its printed word (`active`, `activating`, `inactive`, `failed`, ...). */
	unitState: (unit: string) => Promise<string>;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
	/** The note binds.sh left in /run/neo-unlock/binds-failed (why the state was not bound), if any. */
	startFailure?: () => Promise<string | null>;
	/** The parts of `recovery-kit`, `passwd` and `restore-header` (cryptsetup, the volume's recovery files, the header backups). */
	recovery?: RecoveryDeps;
	/**
	 * Preboot hosts (`/etc/neo/preboot.conf` is there): the unlock happens before the system boots, so `neo-unlock` has nothing to open. `present` says
	 * whether this is such a host; `status` runs `neo-preboot status` and returns its exit code.
	 */
	preboot?: { present: () => Promise<boolean>; status: () => Promise<number> };
	/** What `conversion-check` looks at (phase 1 of the conversion). */
	conversionCheck?: ConversionCheckDeps;
	/** What `conversion-exempt` reads (phase 1 of the conversion). */
	conversionExempt?: ConversionExemptDeps;
}

/** The reason binds.sh stopped, as a sentence for the terminal, or null. Only its exact shape counts (it comes from a file). */
async function bindsFailure(deps: CliDeps): Promise<string | null> {
	const note = parseStartFailure(
		(await deps.startFailure?.().catch(() => null)) ?? "",
	);
	return note === null
		? null
		: `The state could not be bound into place (${note}). Look at: systemctl status neo-state-binds.service`;
}

const SOURCE_OK = /^[A-Za-z0-9:._%-]{1,64}$/;

/** Who is asking, for the attempts log: `ssh:<ip>`, `ssh` (an ssh terminal whose address sudo dropped), or `console`. */
export function sourceOf(
	env: Record<string, string | undefined>,
	ttyName: string | null,
): string {
	const client = env.SSH_CLIENT?.split(" ")[0] ?? "";
	if (client !== "") {
		const s = `ssh:${client}`;
		return SOURCE_OK.test(s) ? s : "ssh";
	}
	// sudo's default environment drops SSH_CLIENT: an ssh login has a pseudo-terminal, the console a /dev/tty<N>. Known and cosmetic
	// (review M9): with Debian's `Defaults use_pty` sudo gives the command a /dev/pts terminal of its own even on the console, so most
	// unlocks are logged as `ssh`; the address (`ssh:<ip>`) shows only where SSH_CLIENT survives (sudo -E, or a sudoers env_keep).
	if (ttyName?.startsWith("/dev/pts/")) return "ssh";
	return "console";
}

export type UnlockState = "locked" | "open" | "starting" | "ready";

/** locked: no volume; open: volume open, nothing started; starting: units coming up; ready: neo.service is active. */
export async function stateOf(
	deps: Pick<CliDeps, "deviceOpen" | "unitState">,
): Promise<UnlockState> {
	if (!(await deps.deviceOpen())) return "locked";
	if ((await deps.unitState("neo.service")) === "active") return "ready";
	const target = await deps.unitState("neo-unlocked.target");
	return target === "active" || target === "activating" ? "starting" : "open";
}

const USAGE = `usage: sudo neo-unlock [--stdin]    open the encrypted state (asks for the password)
       sudo neo-unlock status        locked / open / starting / ready
       sudo neo-unlock recovery-kit [--html] [--new-neo-code]
                                     the recovery key, the backup password and neod's recovery code (asks for the password)
       sudo neo-unlock passwd [--recovery-key]
                                     change the password (asks for the old one and the new one twice; with
                                     --recovery-key the old one is lost: the recovery key takes its place)
       sudo neo-unlock header-backup make a new encrypted backup of the disk's header on the NAS (asks for the password)
       sudo neo-unlock restore-header <file>
                                     put a LUKS header backup (from the NAS) back, with the recovery key (while locked)
       sudo neo-unlock conversion-check
                                     is the backup repository ready for the conversion? (exit 0 only when it is)
       sudo neo-unlock conversion-exempt
                                     the stacks with nothing to back up, and every Docker volume (phase 1 of the conversion)`;

const PREBOOT_UNLOCKED =
	"This system is already unlocked: on this host the unlock happens before it boots (the lock page, `ssh -p 2222 <user>@<host>`, or the console). There is nothing to open here. `sudo neo-unlock status` shows the encryption.";
const PREBOOT_RESTORE_HEADER =
	"A LUKS header can only be restored from the unlock environment, with the system not running. Reboot, do not unlock on the lock page, connect with `ssh -p 2222 <user>@<host> restore-header < <header copy>` and then `ssh -t -p 2222 <user>@<host> restore-header`.";

const NEO_START_TIMEOUT_MS = 5 * 60 * 1000;

async function waitForNeo(
	deps: CliDeps,
): Promise<"ready" | "timeout" | "failed"> {
	const start = deps.now();
	let last = "";
	for (;;) {
		const state = await stateOf(deps);
		if (state !== last) {
			deps.out(
				state === "ready"
					? "neod is up."
					: state === "starting"
						? "Starting neod and the services that need the state..."
						: "Opened; waiting for the start to begin...",
			);
			last = state;
		}
		if (state === "ready") return "ready";
		const why = await bindsFailure(deps);
		if (why !== null) {
			deps.err(why);
			return "failed";
		}
		if (deps.now() - start > NEO_START_TIMEOUT_MS) return "timeout";
		await deps.sleep(2000);
	}
}

async function unlock(args: string[], deps: CliDeps): Promise<number> {
	const useStdin = args.includes("--stdin");
	for (const a of args)
		if (a !== "--stdin") {
			deps.err(`unknown argument: ${a}\n${USAGE}`);
			return EXIT_USAGE;
		}
	if (!deps.stdinIsTty && !useStdin) {
		deps.err(
			"neo-unlock needs a terminal to ask for the password (use ssh -t, or --stdin for a script)",
		);
		return EXIT_USAGE;
	}
	if (await deps.deviceOpen()) {
		// Nothing to open: no password is asked. Wait for the start, which the first unlock began.
		deps.out("The state volume is already open.");
		if ((await stateOf(deps)) === "open") {
			const why = await bindsFailure(deps);
			if (why !== null) deps.err(why);
			deps.err(
				"Nothing has started yet. Start it with: systemctl start neo-unlocked.target",
			);
			return EXIT_FAILED;
		}
		const waited = await waitForNeo(deps);
		if (waited === "ready") return EXIT_OK;
		if (waited === "failed") return EXIT_FAILED;
		deps.err(
			"neod is not up. Look at: systemctl status neo-unlocked.target neo.service (start it with: systemctl start neo-unlocked.target)",
		);
		return EXIT_FAILED;
	}
	let secret: string;
	try {
		if (useStdin) {
			// One trailing newline is the line's end, not part of the password; `echo pw | neo-unlock --stdin` works.
			secret = (await deps.readStdin()).replace(/\r?\n$/, "");
		} else {
			secret = await deps.readSecretTty("Password: ");
		}
	} catch (e) {
		deps.err(
			e instanceof UnsupportedKeyError
				? e.message
				: "could not read the password",
		);
		return EXIT_USAGE;
	}
	// not after the wait for the start: Ctrl-C has to work there
	deps.echoOn?.();
	if (secret === "") {
		deps.err("no password given");
		return EXIT_USAGE;
	}
	let answer: OpenResponse;
	try {
		answer = await deps.send({
			op: "open",
			secret,
			source: sourceOf(deps.env, deps.ttyName),
		});
	} catch (e) {
		deps.err(
			`${(e as Error).message}. Is neo-unlock-open.socket running? (systemctl status neo-unlock-open.socket)`,
		);
		return EXIT_FAILED;
	} finally {
		secret = "";
	}
	switch (answer.result) {
		case "wrong":
			deps.err("Wrong password.");
			return EXIT_WRONG;
		case "busy":
			deps.err("Another unlock is running. Try again in a moment.");
			return EXIT_FAILED;
		case "error":
			deps.err(`Unlock failed: ${answer.message ?? "unknown error"}`);
			return EXIT_FAILED;
		default:
			deps.out(answer.result === "opened" ? "Unlocked." : "Already open.");
	}
	const waited = await waitForNeo(deps);
	if (waited === "ready") return EXIT_OK;
	if (waited === "failed") return EXIT_FAILED;
	deps.err(
		"neod did not come up within 5 minutes. Look at: systemctl status neo-unlocked.target neo.service",
	);
	return EXIT_FAILED;
}

async function status(deps: CliDeps): Promise<number> {
	const state = await stateOf(deps);
	deps.out(
		{
			locked: "locked",
			open: "open (nothing started yet)",
			starting: "open, units starting",
			ready: "ready (neod is running)",
		}[state],
	);
	if (state === "open" || state === "starting") {
		const why = await bindsFailure(deps);
		if (why !== null) deps.out(why);
	}
	return EXIT_OK;
}

/** The whole command. Returns the exit code. */
export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
	try {
		return await dispatch(argv, deps);
	} finally {
		// a command that ended between two prompts
		deps.echoOn?.();
	}
}

async function dispatch(argv: string[], deps: CliDeps): Promise<number> {
	if (!deps.isRoot()) {
		deps.err("neo-unlock must run as root: run with sudo (sudo neo-unlock)");
		return EXIT_USAGE;
	}
	const [cmd, ...rest] = argv;
	// Preboot hosts: the volume was opened before this system booted. The commands that would open or restore it say where that happens.
	if (
		deps.preboot &&
		(await deps.preboot.present().catch(() => false)) &&
		(cmd === undefined ||
			cmd === "status" ||
			cmd === "restore-header" ||
			(cmd.startsWith("-") && !["-h", "--help"].includes(cmd)))
	) {
		if (cmd === "status") return deps.preboot.status();
		if (cmd === "restore-header") {
			deps.err(PREBOOT_RESTORE_HEADER);
			return EXIT_FAILED;
		}
		deps.out(PREBOOT_UNLOCKED);
		return EXIT_OK;
	}
	switch (cmd) {
		case "status":
			return status(deps);
		case "recovery-kit":
			return runRecoveryKit(rest, deps);
		case "passwd":
			return runPasswd(rest, deps);
		case "header-backup":
			return runHeaderBackup(rest, deps);
		case "restore-header":
			return runRestoreHeader(rest, deps);
		case "conversion-check":
			return runConversionCheck(deps);
		case "conversion-exempt":
			return runConversionExempt(deps);
		case "-h":
		case "--help":
		case "help":
			deps.out(USAGE);
			return EXIT_OK;
		case undefined:
			return unlock([], deps);
		default:
			if (cmd.startsWith("-")) return unlock([cmd, ...rest], deps);
			deps.err(`unknown command: ${cmd}\n${USAGE}`);
			return EXIT_USAGE;
	}
}

async function runConversionCheck(deps: CliDeps): Promise<number> {
	if (!deps.conversionCheck) {
		deps.err("neo-unlock cannot check the backup repository on this host");
		return EXIT_FAILED;
	}
	const problems = await conversionProblems(deps.conversionCheck);
	if (problems.length === 0) {
		deps.out("The backup repository is ready for the conversion.");
		return EXIT_OK;
	}
	for (const p of problems) deps.err(`not ready: ${p}`);
	return EXIT_FAILED;
}

/** `stack <name>` per stack with nothing to back up, then `volume <name>` per Docker volume (read by install/tools/state-lock/common.sh). */
async function runConversionExempt(deps: CliDeps): Promise<number> {
	if (!deps.conversionExempt) {
		deps.err("neo-unlock cannot read the stacks and volumes on this host");
		return EXIT_FAILED;
	}
	const r = await conversionExempt(deps.conversionExempt);
	if (!r.ok) {
		deps.err(r.error);
		return EXIT_FAILED;
	}
	for (const s of r.stacks) deps.out(`stack ${s}`);
	for (const v of r.volumes) deps.out(`volume ${v}`);
	return EXIT_OK;
}

/** The part of a terminal's stdin that reading a password needs (process.stdin on a TTY has all of it). */
export interface TtyInput {
	isTTY?: boolean;
	isRaw?: boolean;
	setRawMode?: (mode: boolean) => unknown;
	resume: () => unknown;
	pause: () => unknown;
	on: (event: "data", listener: (buf: Buffer) => void) => unknown;
	removeListener: (event: "data", listener: (buf: Buffer) => void) => unknown;
}

export type LineEnd = "enter" | "interrupt" | "eof";

/**
 * The line editor behind the password prompt. It is fed the raw bytes of a terminal in raw mode and keeps what was typed as
 * code points. It never moves a cursor and never echoes; it only knows which keys are text and which are not:
 *   - text: every printable code point, exactly as typed (no normalisation: the bytes are the password)
 *   - Backspace (DEL or ^H) removes the last code point, Ctrl-U clears the line
 *   - an escape sequence is ignored as a whole: CSI (ESC [ ... final byte: arrows, Home, End, Delete, F-keys), SS3 (ESC O x) and
 *     Alt+key (ESC x). They may arrive split over several reads: an ESC at the end of a read waits for the next one, which
 *     continues the sequence when it starts with `[` or `O` and otherwise means the ESC key was pressed alone
 *   - other control characters are dropped; Enter ends the line, Ctrl-C interrupts, Ctrl-D on an empty line is end of input
 * A multi-byte character that is split between two reads is decoded whole.
 */
export class SecretLineEditor {
	/**
	 * Set when the line had a key that this editor cannot reproduce the way a browser would: an escape sequence (cursor keys, Home,
	 * End, Delete, function keys), Alt/Meta+key, any other control key, invalid UTF-8 (U+FFFD), or a Backspace over part of a grapheme
	 * cluster (a browser removes the whole cluster). The line is then not what the owner sees in their head and not what the lock page
	 * would send: readSecretFromTty refuses it (review N5) instead of passing on a different password.
	 */
	dirty = false;
	private chars: string[] = [];
	private state: "none" | "esc" | "csi" | "ss3" = "none";
	private readonly decoder = new StringDecoder("utf8");

	/** The line typed so far. */
	get value(): string {
		return this.chars.join("");
	}

	/** Feeds one read of the terminal. Returns how the line ended, or null when it goes on (the rest of the read is dropped then). */
	feed(buf: Buffer): LineEnd | null {
		const cps = Array.from(this.decoder.write(buf));
		for (let i = 0; i < cps.length; i++) {
			const ch = cps[i] as string;
			if (this.state === "esc") {
				this.state = "none";
				if (ch === "[") {
					this.state = "csi";
					continue;
				}
				if (ch === "O") {
					this.state = "ss3";
					continue;
				}
				// the ESC key on its own: ch is an ordinary key
			} else if (this.state === "csi") {
				// parameter and intermediate bytes (0x20-0x3F) go on, a final byte (0x40-0x7E) ends it
				if (ch >= " " && ch <= "?") continue;
				if (ch >= "@" && ch <= "~") {
					this.state = "none";
					continue;
				}
				// anything else (a control character, DEL, a non-ASCII character) ends a broken sequence and counts as itself:
				// Enter must never be swallowed
				this.state = "none";
			} else if (this.state === "ss3") {
				this.state = "none";
				if (ch >= " " && ch !== "\u007f") continue;
			}
			if (ch === "\u001b") {
				this.dirty = true;
				if (i === cps.length - 1) {
					this.state = "esc";
					continue;
				}
				const next = cps[i + 1];
				i++;
				if (next === "[") this.state = "csi";
				else if (next === "O") this.state = "ss3";
				// else Alt+key: both are dropped
				continue;
			}
			if (ch === "\r" || ch === "\n") return "enter";
			if (ch === "\u0003") return "interrupt";
			if (ch === "\u0004") {
				if (this.chars.length === 0) return "eof";
				this.dirty = true;
				continue;
			}
			if (ch === "\u007f" || ch === "\b") {
				if (this.lastClusterLength() > 1) this.dirty = true;
				this.chars.pop();
				continue;
			}
			if (ch === "\u0015") {
				// the line is gone, and with it what an earlier key (an arrow, a Delete) could have done to it (review 3 p8)
				this.chars = [];
				this.dirty = false;
				continue;
			}
			if (ch < " " || (ch >= "\u0080" && ch <= "\u009f")) {
				this.dirty = true;
				continue;
			}
			if (ch === "�") this.dirty = true;
			this.chars.push(ch);
		}
		return null;
	}

	/** How many code points the last user-perceived character (grapheme cluster) of the line has. */
	private lastClusterLength(): number {
		if (this.chars.length < 2) return this.chars.length;
		let last = "";
		for (const s of new Intl.Segmenter().segment(this.value)) last = s.segment;
		return Array.from(last).length;
	}
}

/** The whole entry is refused (review N5): it had a key that cannot be turned into the same password the lock page would send. */
export class UnsupportedKeyError extends Error {
	constructor() {
		super(
			"Unsupported key — type the password again with letters, digits and symbols only; no arrow/Delete/Alt keys",
		);
		this.name = "UnsupportedKeyError";
	}
}

/**
 * The password prompts of one command: the terminal's echo is off from before the first until `done()`, which is called after the last.
 * In between, what is typed while a password is still checked, or while the next prompt is on its way out, would else be shown.
 */
export function secretPrompts(
	stdin: TtyInput,
	write: (text: string) => void,
): { read: (prompt: string) => Promise<string>; done: () => void } {
	let held = false;
	return {
		read: (prompt) => {
			if (stdin.isTTY) {
				held = true;
				stdin.setRawMode?.(true);
			}
			return readSecretFromTty(stdin, prompt, write);
		},
		done: () => {
			if (held) stdin.setRawMode?.(false);
			held = false;
		},
	};
}

/**
 * Reads one line from a terminal without echo: raw mode, so the terminal does not print what is typed, and nothing is written
 * back either (not even stars). `write` only ever gets the prompt and a final newline. Ctrl-C and Ctrl-D (on an empty line)
 * end the read with an error. The keys are interpreted by SecretLineEditor. The mode is set before the prompt goes out, and
 * afterwards is what it was before (see secretPrompts).
 */
export function readSecretFromTty(
	stdin: TtyInput,
	prompt: string,
	write: (text: string) => void,
): Promise<string> {
	return new Promise((resolve, reject) => {
		if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
			reject(new Error("not a terminal"));
			return;
		}
		const wasRaw = stdin.isRaw === true;
		stdin.setRawMode(true);
		write(prompt);
		stdin.resume();
		const editor = new SecretLineEditor();
		const finish = (fn: () => void) => {
			stdin.setRawMode?.(wasRaw);
			stdin.pause();
			stdin.removeListener("data", onData);
			write("\n");
			fn();
		};
		const onData = (buf: Buffer) => {
			const end = editor.feed(buf);
			if (end === "enter")
				finish(() =>
					editor.dirty
						? reject(new UnsupportedKeyError())
						: resolve(editor.value),
				);
			else if (end === "interrupt")
				finish(() => reject(new Error("interrupted")));
			else if (end === "eof") finish(() => reject(new Error("end of input")));
		};
		stdin.on("data", onData);
	});
}

/** The longest password that can be set: the lock page and the root socket accept 512 UTF-16 units and refuse more (review 3 p8). */
export const NEW_SECRET_MAX = 512;
/** The shortest: one rule for the conversion (install/tools/state-lock/common.sh), `passwd` and `passwd --recovery-key` (review 9, m10). */
export const NEW_SECRET_MIN = 12;
/**
 * The most bytes a new password may take as the lock page and the socket carry it (JSON-escaped UTF-8: a quote or a backslash is two bytes, an umlaut two,
 * an emoji four). The page's body limit and the socket's request limit are 1 KiB for the whole request, with room for the other fields: 900 is what is left
 * for the password (final review M3). Also in install/tools/state-lock/common.sh (CONV_MAX_PASSWORD_BYTES).
 */
export const NEW_SECRET_MAX_BYTES = 900;

/**
 * Why a password may not be SET, or null. It must be something that the lock page and the socket can send back: not empty, at
 * most 512 and at least 12 UTF-16 units (they refuse more, which would lock the owner out of both), and in Unicode normal form C (no path
 * normalises what is typed, so a password in another form would only open from the device that typed it).
 */
export function newSecretProblem(secret: string): string | null {
	if (secret === "") return "An empty password is not allowed.";
	if (secret.length < NEW_SECRET_MIN)
		return `A password needs at least ${NEW_SECRET_MIN} characters (this one has ${secret.length}).`;
	if (secret.length > NEW_SECRET_MAX)
		return `A password can have at most ${NEW_SECRET_MAX} characters (this one has ${secret.length}); the lock page could not send a longer one.`;
	// JSON.stringify's quotes are not part of the secret
	const bytes = Buffer.byteLength(JSON.stringify(secret)) - 2;
	if (bytes > NEW_SECRET_MAX_BYTES)
		return `This password takes ${bytes} bytes as the lock page sends it (UTF-8; a quote or a backslash counts twice), and the page and the socket carry at most ${NEW_SECRET_MAX_BYTES} bytes of password. Use a shorter one, or fewer non-ASCII characters.`;
	if (secret !== secret.normalize("NFC"))
		return "This password is not in Unicode normal form C (an accented letter typed as a base letter plus a mark). Type it as single characters, or use another password.";
	return null;
}

export interface NewSecretOptions {
	prompt?: string;
	confirmPrompt?: string;
	/** How many times the owner may type two entries that differ (or an empty one) before it gives up. */
	attempts?: number;
}

/**
 * Asks for a password that is about to be SET (neo-unlock passwd, the conversion): twice, and only an exact match counts. A
 * password that was set to bytes the owner did not mean is a lockout, so a typo must show up as a mismatch here. Nothing is
 * normalised, trimmed or case-folded. `read` is one prompt, e.g. `deps.readSecretTty`. Ctrl-C and end of input (errors of
 * `read`) end it at once.
 */
export async function readNewSecret(
	read: (prompt: string) => Promise<string>,
	write: (text: string) => void,
	o: NewSecretOptions = {},
): Promise<string> {
	const attempts = o.attempts ?? 3;
	for (let i = 0; i < attempts; i++) {
		try {
			const first = await read(o.prompt ?? "New password: ");
			const problem = newSecretProblem(first);
			if (problem !== null) {
				write(`${problem}\n`);
				continue;
			}
			const second = await read(o.confirmPrompt ?? "Type it again: ");
			if (first === second) return first;
			write("The two entries differ. Try again.\n");
		} catch (e) {
			if (!(e instanceof UnsupportedKeyError)) throw e;
			write(`${e.message}\n`);
		}
	}
	throw new Error("the two entries did not match");
}
