import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import {
	remoteCommand,
	runWithPassword,
	SPLIT_AUTHORIZED_KEYS,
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
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Runs on the machine as its user, started as `sh -c <script> neo-enrol <public key> <tmux settings>`: the data arrives
 * as positional parameters, so nothing of it is ever parsed as shell. The key is installed idempotently: lines that
 * end in `neo-terminal` are replaced, every other line stays. It only works from the address neo connects from
 * (`from=`), without agent or X11 forwarding, `~/.ssh/rc` or commands of its own (`restrict`), with a terminal (`pty`) and
 * with `port-forwarding`: the forward to the unix socket of the VS Code server (`restrict` alone refuses it, TCP and
 * stream-local alike). A shell as that user can open any socket anyway; the option only lets ssh do it. A linked
 * `authorized_keys` is left alone (`neo-enrol:link`): `mv` onto the link would leave a frozen copy in its place, so a
 * key revoked in the source would stay valid.
 */
export const ENROL_SCRIPT = [
	"set -e",
	"umask 077",
	'key="$1"; conf="$2"',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template
	'client="${SSH_CONNECTION%% *}"',
	'[ -n "$client" ] || exit 70',
	'mkdir -p "$HOME/.ssh" "$HOME/.config/neo"',
	'file="$HOME/.ssh/authorized_keys"',
	'if [ -L "$file" ]; then echo neo-enrol:link; exit 0; fi',
	'touch "$file"',
	'tmp="$file.neo.$$"; mine="$file.neo-own.$$"; own=" neo-terminal[[:space:]]*\\$"',
	'trap \'rm -f "$tmp" "$mine"\' EXIT',
	...SPLIT_AUTHORIZED_KEYS,
	`printf '%s\\n' "from=\\"$client\\",${TERMINAL_KEY_OPTIONS} $key neo-terminal" >> "$tmp"`,
	'chmod 600 "$tmp"',
	'mv "$tmp" "$file"',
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
	'tmp="$file.neo.$$"; mine="$file.neo-own.$$"; out="$file.neo-new.$$"; own=" $key neo-terminal[[:space:]]*\\$"',
	'trap \'rm -f "$tmp" "$mine" "$out"\' EXIT',
	...SPLIT_AUTHORIZED_KEYS,
	'if [ ! -s "$mine" ]; then echo neo-access:no-line; exit 0; fi',
	// the new line goes where the first old one was; head and tail copy bytes as they are
	'at=$(LC_ALL=C grep -a -n "$own" "$file" | head -n 1 | LC_ALL=C cut -d: -f1)',
	'{ if [ "$at" -gt 1 ]; then head -n "$((at - 1))" "$tmp"; fi',
	`printf '%s\\n' "from=\\"$client\\",${TERMINAL_KEY_OPTIONS} $key neo-terminal"`,
	'tail -n "+$at" "$tmp"; } > "$out"',
	'if cmp -s "$out" "$file"; then echo neo-access:unchanged; exit 0; fi',
	'chmod 600 "$out"',
	'mv "$out" "$file"',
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
		// The password goes into ssh's own prompt, once; `text` has no trace of it (see `runWithPassword`).
		const { code, text, sawPrompt, rejected, said } = await runWithPassword({
			spawnPty,
			file: "ssh",
			args: enrolArgs(
				{ user, ip: machine.ip, alias },
				files.knownHostsFile,
				remote,
			),
			password: options.password,
			timeoutMs,
		});

		// The markers are asked with `said`: a password that is part of one is cut out of `text`.
		if (isHostKeyChanged(text))
			throw new NeoError(
				"CONFLICT",
				`The host key of ${machine.name} changed; remove it in Settings > Security & keys if this is expected`,
			);
		if (code === 0 && said("neo-enrol:ok")) {
			const fingerprints = fingerprintsInFile(
				await readFile(files.knownHostsFile, "utf8").catch(() => ""),
			);
			return {
				hostKeyFingerprint: fingerprints[0] ?? "",
				tmux: said("neo-enrol:tmux=yes"),
				hostKeyAlias: alias,
			};
		}
		if (code === 0 && said("neo-enrol:link"))
			throw new NeoError(
				"CONFLICT",
				`authorized_keys of ${user} on ${machine.name} is a link to another file. neod did not change it. Make it a regular file, then set up the terminal access again.`,
			);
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
