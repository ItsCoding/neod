import { isIP } from "node:net";
import { remoteCommand, type SpawnTextPty, spawnTextPty } from "@neo/host";
import { NeoError, VmUser } from "@neo/shared";
import { hostKeyAliasOf } from "./enrol.js";
import type { SshIdentity } from "./identity.js";
import { isHostKeyChanged } from "./knownhosts.js";

// Installing tmux in an enrolled machine (2c.7). neo logs in with its own key (the host key is pinned at enrolment, so
// a different machine behind the address gets nothing), runs one fixed script, and answers the machine's `sudo` prompt
// once with the account's password. The password is typed into the terminal by this module and nowhere else: never in
// argv or the environment, never logged, never stored, never answered twice.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** What sudo is told to print before it asks (`-p`). The second time it shows up the password was wrong. */
export const SUDO_PROMPT = "neo-sudo:";
const SUDO_PROMPT_SEEN = /neo-sudo:\s*$/;
/** Installing packages takes a while on a slow mirror. */
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
/** Enough to find the markers; a machine cannot make neo keep more. */
const KEEP_CHARS = 32_768;
const NO_SUDO_RIGHTS =
	/is not in the sudoers file|may not run sudo|is not allowed to (?:execute|run)|not allowed to run sudo/i;

/**
 * Runs in the machine as the enrolled user, started as `sh -c <script> neo-tmux`. It takes no arguments and holds no
 * data of neo's: the only thing that ever runs as root is one fixed `sh -c` text per package manager below, chosen by
 * this script (never by a value that came from outside). Markers: `neo-tmux:present` (nothing to do),
 * `neo-tmux:nosudo`, `neo-tmux:nopm`, `neo-tmux:ok`, `neo-tmux:fail=<exit status>`.
 */
export const INSTALL_TMUX_SCRIPT = [
	"set -u",
	"if command -v tmux >/dev/null 2>&1; then echo neo-tmux:present; exit 0; fi",
	"as_root() {",
	'\tif [ "$(id -u)" = 0 ]; then "$@"; else sudo -S -p neo-sudo: "$@"; fi',
	"}",
	'if [ "$(id -u)" != 0 ] && ! command -v sudo >/dev/null 2>&1; then echo neo-tmux:nosudo; exit 0; fi',
	"if command -v apt-get >/dev/null 2>&1; then",
	"\tcmd='export DEBIAN_FRONTEND=noninteractive; apt-get update && apt-get install -y tmux'",
	"elif command -v dnf >/dev/null 2>&1; then",
	"\tcmd='dnf install -y tmux'",
	"elif command -v apk >/dev/null 2>&1; then",
	"\tcmd='apk update && apk add tmux'",
	"elif command -v pacman >/dev/null 2>&1; then",
	"\tcmd='pacman -S --noconfirm --needed tmux'",
	"elif command -v zypper >/dev/null 2>&1; then",
	"\tcmd='zypper --non-interactive install tmux'",
	"else",
	"\techo neo-tmux:nopm; exit 0",
	"fi",
	'as_root sh -c "$cmd"',
	"status=$?",
	// Forget the cached sudo credential of this session; the terminal is gone in a moment anyway.
	"sudo -k >/dev/null 2>&1 || true",
	"if command -v tmux >/dev/null 2>&1; then echo neo-tmux:ok; else echo neo-tmux:fail=$status; fi",
].join("\n");

export interface InstallTmuxOptions {
	machine: { uuid: string; name: string; ip: string; port?: number };
	user: string;
	password: string;
	/** Lends the vault key and the pinned host keys of the machine. */
	identity: SshIdentity;
	spawnPty?: SpawnTextPty;
	timeoutMs?: number;
}

export interface InstallTmuxResult {
	/** tmux is in the machine now. */
	present: true;
	/** False when it was there already and nothing was installed. */
	installed: boolean;
}

/** The ssh command line: key only, the pinned host key (an unknown or changed one is refused), a terminal for sudo. */
export function installTmuxArgs(
	opts: { user: string; ip: string; port: number; alias: string },
	files: { keyFile: string; knownHostsFile: string },
	remote: string,
): string[] {
	return [
		"-tt",
		// Neither a user nor a system ssh config: only what is listed here.
		"-F",
		"/dev/null",
		"-p",
		String(opts.port),
		"-o",
		"IdentitiesOnly=yes",
		"-o",
		`HostKeyAlias=${opts.alias}`,
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		`UserKnownHostsFile=${files.knownHostsFile}`,
		"-o",
		"GlobalKnownHostsFile=/dev/null",
		"-o",
		"BatchMode=yes",
		"-o",
		"ClearAllForwardings=yes",
		"-o",
		"LogLevel=ERROR",
		"-o",
		"ConnectTimeout=10",
		"-i",
		files.keyFile,
		`${opts.user}@${opts.ip}`,
		remote,
	];
}

function checked(options: InstallTmuxOptions): void {
	const { machine, user, password } = options;
	if (!VmUser.safeParse(user).success)
		throw new NeoError("INVALID", "Not a valid user name");
	if (password === "" || password.length > 1024 || /\p{Cc}/u.test(password))
		throw new NeoError("INVALID", "Not a valid password");
	if (!UUID.test(machine.uuid) || isIP(machine.ip) === 0)
		throw new NeoError("INVALID", "The machine has no usable address");
}

/**
 * Installs tmux in the machine for the enrolled `user`. The password answers the machine's sudo prompt, once; a second
 * prompt means it was wrong and the install is stopped. Nothing of the machine's output is put into an error.
 */
export async function installTmux(
	options: InstallTmuxOptions,
): Promise<InstallTmuxResult> {
	checked(options);
	const { machine, user, identity } = options;
	const port = machine.port ?? 22;
	const spawnPty = options.spawnPty ?? spawnTextPty;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const alias = hostKeyAliasOf(machine.uuid);
	const remote = remoteCommand("sh", "-c", INSTALL_TMUX_SCRIPT, "neo-tmux");

	const files = await identity.open({ host: alias, port, user });
	try {
		let secret: string | null = options.password;
		let output = "";
		let sawPrompt = false;
		let rejected = false;
		const pty = spawnPty(
			"ssh",
			installTmuxArgs({ user, ip: machine.ip, port, alias }, files, remote),
			// No SSH_ASKPASS, no secret: the password goes in through the terminal, once.
			{ PATH: process.env.PATH ?? "/usr/bin:/bin", TERM: "dumb", LANG: "C" },
		);
		const code = await new Promise<number | null>((resolve) => {
			const timer = setTimeout(() => {
				pty.kill();
				resolve(null);
			}, timeoutMs);
			pty.onData((chunk) => {
				output = (output + chunk).slice(-KEEP_CHARS);
				if (!SUDO_PROMPT_SEEN.test(output)) return;
				if (secret === null) {
					// Asked again after the one answer: wrong password. Never answer twice.
					if (sawPrompt) {
						rejected = true;
						pty.kill();
					}
					return;
				}
				pty.write(`${secret}\n`);
				secret = null;
				sawPrompt = true;
				output = "";
			});
			pty.onExit((exit) => {
				clearTimeout(timer);
				resolve(exit);
			});
		});
		secret = null;
		// Should the terminal have echoed the password, nothing below may carry it.
		const text = output.split(options.password).join("").replaceAll("\r", "");

		if (isHostKeyChanged(text) || /Host key verification failed/i.test(text))
			throw new NeoError(
				"CONFLICT",
				`The host key of ${machine.name} is not the one neod saved; remove the terminal access and set it up again if this is expected`,
			);
		if (code === 0 && text.includes("neo-tmux:present"))
			return { present: true, installed: false };
		if (code === 0 && text.includes("neo-tmux:ok"))
			return { present: true, installed: true };
		if (rejected)
			throw new NeoError("INVALID", "Wrong password or no sudo rights");
		if (text.includes("neo-tmux:nosudo") || NO_SUDO_RIGHTS.test(text))
			throw new NeoError(
				"CONFLICT",
				`${user} cannot use sudo; install tmux as root in ${machine.name}`,
			);
		if (text.includes("neo-tmux:nopm"))
			throw new NeoError(
				"CONFLICT",
				`${machine.name} has no package manager neod knows (apt, dnf, apk, pacman, zypper); install tmux there by hand`,
			);
		if (code === null)
			throw new NeoError(
				"UNAVAILABLE",
				`${machine.name} did not finish installing tmux in time; look at its package manager (a half-finished install may need dpkg --configure -a)`,
			);
		const failed = /neo-tmux:fail=(\d{1,3})/.exec(text);
		if (failed)
			throw new NeoError(
				"CONFLICT",
				`The package manager in ${machine.name} failed (exit ${failed[1]}), so tmux is not installed; check that the machine can reach its package mirrors`,
			);
		if (
			/Permission denied|Connection refused|timed out|No route to host|Network is unreachable|Could not resolve/i.test(
				text,
			)
		)
			throw new NeoError(
				"UNAVAILABLE",
				`${machine.name} could not be reached over ssh with neod's key`,
			);
		throw new NeoError("INTERNAL", "tmux could not be installed");
	} finally {
		await files.dispose().catch(() => undefined);
	}
}
