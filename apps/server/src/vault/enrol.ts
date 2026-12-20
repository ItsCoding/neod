import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import {
	remoteCommand,
	type SpawnTextPty,
	spawnTextPty,
	TERMINAL_KEY_OPTIONS,
	type TerminalDriver,
} from "@neo/host";
import { NeoError, VmUser } from "@neo/shared";
import type { SshIdentity } from "./identity.js";
import { fingerprintsInFile, isHostKeyChanged } from "./knownhosts.js";

// Enrolment of a machine's terminal key (spec 4.8). Once, with the VM user's password, neo logs in over ssh and installs
// its own public key for that user; every later session uses the key only. The password is typed into the ssh prompt by
// this module and nowhere else: never in argv or the environment, never logged, never stored.

/** The alias a machine's host keys are kept under. The uuid is stable, the address is not. */
export const hostKeyAliasOf = (uuid: string) => `neo-vm-${uuid}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** `<type> <base64>`: nothing a shell or an authorized_keys option parser could take for more. */
const PUBLIC_KEY =
	/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]{16,8192}={0,3}$/;
const PASSWORD_PROMPT = /[Pp]assword[^\r\n]*:\s*$/;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Enough to find the markers and ssh's error texts; a machine cannot make neo keep more. */
const KEEP_CHARS = 32_768;

/**
 * Runs on the machine as its user, started as `sh -c <script> neo-enrol <public key> <tmux settings>`: the data arrives
 * as positional parameters, so nothing of it is ever parsed as shell. The key is installed idempotently: lines that
 * end in `neo-terminal` are replaced, every other line stays. It only works from the address neo connects from
 * (`from=`), without agent or X11 forwarding, `~/.ssh/rc` or commands of its own (`restrict`), with a terminal (`pty`) and
 * with `port-forwarding`: the forward to the unix socket of the VS Code server (`restrict` alone refuses it, TCP and
 * stream-local alike). A shell as that user can open any socket anyway; the option only lets ssh do it.
 */
export const ENROL_SCRIPT = [
	"set -e",
	"umask 077",
	'key="$1"; conf="$2"',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template
	'client="${SSH_CONNECTION%% *}"',
	'[ -n "$client" ] || exit 70',
	'mkdir -p "$HOME/.ssh" "$HOME/.config/neo"',
	'touch "$HOME/.ssh/authorized_keys"',
	'tmp="$HOME/.ssh/authorized_keys.neo.$$"',
	"trap 'rm -f \"$tmp\"' EXIT",
	'grep -v " neo-terminal$" "$HOME/.ssh/authorized_keys" > "$tmp" || true',
	`printf '%s\\n' "from=\\"$client\\",${TERMINAL_KEY_OPTIONS} $key neo-terminal" >> "$tmp"`,
	'chmod 600 "$tmp"',
	'mv "$tmp" "$HOME/.ssh/authorized_keys"',
	'printf \'%s\' "$conf" > "$HOME/.config/neo/tmux.conf"',
	"if command -v tmux >/dev/null 2>&1; then echo neo-enrol:tmux=yes; else echo neo-enrol:tmux=no; fi",
	"echo neo-enrol:ok",
].join("\n");

/**
 * Rewrites neo's own line on an already enrolled machine to the current options, over the connection neo has (the old
 * line allows a command channel, not a forward): `sh -c <script> neo-access <public key>`. Only the line that ends in
 * ` <this key> neo-terminal` is replaced, in place, from the address this connection comes from; every other line stays
 * byte for byte; the file is replaced in one `mv`. No such line means nothing is written.
 */
export const ACCESS_SCRIPT = [
	"set -e",
	"umask 077",
	'key="$1"',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template
	'client="${SSH_CONNECTION%% *}"',
	'[ -n "$client" ] || exit 70',
	'dir="$HOME/.ssh"; file="$dir/authorized_keys"',
	'if [ -L "$dir" ] || [ -L "$file" ] || [ ! -f "$file" ]; then echo neo-access:no-line; exit 0; fi',
	'tmp="$dir/authorized_keys.neo.$$"',
	"trap 'rm -f \"$tmp\"' EXIT",
	`TAIL=" $key neo-terminal" WANT="from=\\"$client\\",${TERMINAL_KEY_OPTIONS} $key neo-terminal" awk '`,
	'BEGIN { tail = ENVIRON["TAIL"]; want = ENVIRON["WANT"]; t = length(tail) }',
	"length($0) >= t && substr($0, length($0) - t + 1) == tail { if (!seen) print want; seen = 1; next }",
	"{ print }",
	"END { exit seen ? 0 : 3 }",
	'\' "$file" > "$tmp" || { echo neo-access:no-line; exit 0; }',
	'if cmp -s "$tmp" "$file"; then echo neo-access:unchanged; exit 0; fi',
	'chmod 600 "$tmp"',
	'mv "$tmp" "$file"',
	"echo neo-access:updated",
].join("\n");

export type AccessUpdate = "updated" | "unchanged" | "no-line";

/** Gives neo's key on `target` the current options (see `ACCESS_SCRIPT`). Anything but a clean answer is an error. */
export async function updateTerminalAccess(
	driver: Pick<TerminalDriver, "runScript">,
	target: string,
	publicKey: string,
	signal?: AbortSignal,
): Promise<AccessUpdate> {
	if (!driver.runScript)
		throw new NeoError("UNAVAILABLE", "This machine cannot run scripts");
	const [type = "", blob = ""] = publicKey.trim().split(/\s+/);
	if (!PUBLIC_KEY.test(`${type} ${blob}`))
		throw new NeoError("INVALID", "The terminal key cannot be used");
	const result = await driver.runScript({
		target,
		script: ACCESS_SCRIPT,
		args: [`${type} ${blob}`],
		timeoutMs: 20_000,
		signal,
	});
	const answer = /^neo-access:(updated|unchanged|no-line)$/m.exec(
		result.stdout,
	)?.[1] as AccessUpdate | undefined;
	if (result.code !== 0 || !answer)
		throw new NeoError(
			"UNAVAILABLE",
			"The terminal access could not be updated",
		);
	return answer;
}

export interface EnrolOptions {
	machine: { uuid: string; name: string; ip: string };
	user: string;
	password: string;
	/** Keeps the machine's host keys (trust on first use, under the alias); its key file is not used. */
	identity: SshIdentity;
	/** The vault's default public key, `<type> <base64> [comment]`. */
	publicKey: string;
	/** The content of `/usr/share/neo/tmux.conf`. */
	tmuxConf: string;
	spawnPty?: SpawnTextPty;
	timeoutMs?: number;
}

export interface EnrolResult {
	hostKeyFingerprint: string;
	tmux: boolean;
	hostKeyAlias: string;
}

/** The ssh command line. Everything about the user, address and alias has been checked before it gets here. */
export function enrolArgs(
	opts: { user: string; ip: string; alias: string },
	knownHostsFile: string,
	remote: string,
): string[] {
	return [
		"-tt",
		// Neither a user nor a system ssh config: only what is listed here.
		"-F",
		"/dev/null",
		"-p",
		"22",
		"-o",
		"PreferredAuthentications=password,keyboard-interactive",
		"-o",
		"PubkeyAuthentication=no",
		"-o",
		"NumberOfPasswordPrompts=1",
		"-o",
		"StrictHostKeyChecking=accept-new",
		"-o",
		`HostKeyAlias=${opts.alias}`,
		"-o",
		`UserKnownHostsFile=${knownHostsFile}`,
		"-o",
		"GlobalKnownHostsFile=/dev/null",
		"-o",
		"ClearAllForwardings=yes",
		"-o",
		"ConnectTimeout=10",
		"-o",
		"LogLevel=ERROR",
		`${opts.user}@${opts.ip}`,
		remote,
	];
}

/** Refuses anything that could be more than what it should be, before any process exists. Returns the key to install. */
function checked(options: EnrolOptions): string {
	const { machine, user, password, publicKey } = options;
	if (!VmUser.safeParse(user).success)
		throw new NeoError("INVALID", "Not a valid user name");
	if (password === "" || password.length > 1024 || /\p{Cc}/u.test(password))
		throw new NeoError("INVALID", "Not a valid password");
	if (!UUID.test(machine.uuid) || isIP(machine.ip) === 0)
		throw new NeoError("INVALID", "The machine has no usable address");
	const [type = "", blob = ""] = publicKey.trim().split(/\s+/);
	if (!PUBLIC_KEY.test(`${type} ${blob}`))
		throw new NeoError("INVALID", "The terminal key cannot be used");
	return `${type} ${blob}`;
}

/**
 * Installs neo's terminal key for `user` on the machine, logging in with the password once. Trust on first use for its
 * host key, under `neo-vm-<uuid>`; a key that differs from the stored one is CONFLICT and the password is not sent.
 */
export async function enrolVm(options: EnrolOptions): Promise<EnrolResult> {
	const key = checked(options);
	const { machine, user, identity } = options;
	const spawnPty = options.spawnPty ?? spawnTextPty;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const alias = hostKeyAliasOf(machine.uuid);
	const remote = remoteCommand(
		"sh",
		"-c",
		ENROL_SCRIPT,
		"neo-enrol",
		key,
		options.tmuxConf,
	);

	const files = await identity.open({ host: alias, port: 22, user });
	try {
		let secret: string | null = options.password;
		let output = "";
		let sawPrompt = false;
		let rejected = false;
		const pty = spawnPty(
			"ssh",
			enrolArgs({ user, ip: machine.ip, alias }, files.knownHostsFile, remote),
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
				// Asked again after the one answer (ssh falls back to keyboard-interactive): the password was wrong.
				// Never answer twice.
				if (secret === null && sawPrompt && PASSWORD_PROMPT.test(output)) {
					rejected = true;
					pty.kill();
					return;
				}
				if (secret !== null && PASSWORD_PROMPT.test(output)) {
					pty.write(`${secret}\n`);
					secret = null;
					sawPrompt = true;
					output = "";
				}
			});
			pty.onExit((exit) => {
				clearTimeout(timer);
				resolve(exit);
			});
		});
		secret = null;
		// Should the terminal have echoed the password, nothing below may carry it.
		const text = output.split(options.password).join("").replaceAll("\r", "");

		if (isHostKeyChanged(text))
			throw new NeoError(
				"CONFLICT",
				`The host key of ${machine.name} changed; remove it in Settings > Security & keys if this is expected`,
			);
		if (code === 0 && text.includes("neo-enrol:ok")) {
			const fingerprints = fingerprintsInFile(
				await readFile(files.knownHostsFile, "utf8").catch(() => ""),
			);
			return {
				hostKeyFingerprint: fingerprints[0] ?? "",
				tmux: text.includes("neo-enrol:tmux=yes"),
				hostKeyAlias: alias,
			};
		}
		if (rejected) throw new NeoError("INVALID", "Wrong user or password");
		if (code === null)
			throw new NeoError(
				"UNAVAILABLE",
				`${machine.name} did not answer in time`,
			);
		if (/Permission denied/i.test(text))
			throw new NeoError(
				"INVALID",
				sawPrompt
					? "Wrong user or password"
					: `${machine.name} does not accept password logins`,
			);
		if (
			/Connection refused|timed out|No route to host|Network is unreachable|Could not resolve/i.test(
				text,
			)
		)
			throw new NeoError(
				"UNAVAILABLE",
				`${machine.name} could not be reached over ssh (is sshd running in it?)`,
			);
		throw new NeoError("INTERNAL", "The terminal key could not be installed");
	} finally {
		// Records the host key on first use; a failure here must not hide the real outcome.
		await files.dispose().catch(() => undefined);
	}
}
