import { closeSync, openSync, readSync } from "node:fs";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NeoError, type PasswordRefusal } from "@neo/shared";
import { remoteCommand } from "../quote.js";
import {
	type Asked,
	askpassEnv,
	type ChannelOutcome,
	openAskpassChannel,
	procParentOf,
} from "./askpass-channel.js";
import {
	type LoginGates,
	type LoginOutcome,
	LoginRefused,
	loginGates,
} from "./login-gate.js";
import type { SshRunOptions } from "./run-ssh.js";
import {
	classifySshFailure,
	hostKeyAlgorithmsOf,
	hostPattern,
	parseHostKey,
	type SshOption,
	STRICT_CLOSED_OPTIONS,
	STRICT_LINK_OPTIONS,
	STRICT_LOGIN_OPTIONS,
	STRICT_TRUST_OPTIONS,
	shred,
} from "./ssh.js";
import { RemoteError, type RemoteHostKey } from "./types.js";

// Saved ssh servers (design 2026-12-23, D4 to D6): one generated ssh config file per connection, in a private folder, so that a
// jump host reads the same strict settings as the server behind it (options given with `-o` do not reach a jump host). Every line
// of the file comes from a checked value. Nothing here keeps a secret longer than one ssh process: the key files are overwritten
// and removed when the call is over.

/** The alias of the server and of its jump host inside the generated file. Nothing else is ever a destination. */
const DEST = "neo-dest";
const JUMP = "neo-jump";
/** Where the jump host's ssh writes what it says, in the private folder. */
const JUMP_LOG = "jump.log";
/** How much of it is read: its errors come first, and a server can make ssh write much. */
const JUMP_LOG_MAX = 16 * 1024;

/** How a hop signs in: with a key of its own, or with a saved password that ssh is given only when it asks (D5b). */
export type ServerSignIn =
	| {
			kind: "key";
			/** The OpenSSH private key. Written to a 0600 file for the life of one ssh process; never in argv, env, a log or a message. */
			privateKey: string;
	  }
	| {
			kind: "password";
			/**
			 * Reads the password, only when a prompt is answered. null: not any more (the sign-in was changed or removed since the
			 * connection was resolved). Never in argv, env, a file, a log or a message.
			 */
			password: () => string | null;
			/** Names the login gate: `<server id>/<password epoch>`; a password that is only being tried has a name of its own. */
			gate: string;
	  };

/** One hop of a connection: where it is, who logs in and how, and the one host key it is pinned to. */
export interface ServerHop {
	address: string;
	port: number;
	user: string;
	/** `ssh-ed25519 AAAA...`: the only host key accepted. */
	hostKey: string;
	signIn: ServerSignIn;
}

export interface ServerEndpoint extends ServerHop {
	/** One jump host (that server has no jump of its own). */
	jump?: ServerHop;
}

/** What a login with a saved password came to, told for the hop whose password it is. */
export type ServerAuthReport =
	| { hop: "dest" | "jump"; result: "ok" }
	| {
			hop: "dest" | "jump";
			result: "refused";
			reason: PasswordRefusal;
	  };

/** What a hop is checked for before a line of config is written: the address, the account and the port (no key material). */
export interface ServerPlace {
	address: string;
	port: number;
	user: string;
}

const HOST_NAME = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const USER_NAME = /^[A-Za-z0-9._][A-Za-z0-9._@-]{0,63}$/;
/** A key is a few KiB; more than this is not one. */
const KEY_MAX_CHARS = 32 * 1024;
const REFUSED = "The server has settings ssh cannot use";

const invalid = (): never => {
	throw new NeoError("INVALID", REFUSED);
};

/** A host name, an IPv4 address, or an IPv6 address without a zone (`%`): no whitespace, quote or leading `-` can pass. */
export function isServerAddress(address: unknown): address is string {
	if (typeof address !== "string") return false;
	if (HOST_NAME.test(address) || isIPv4(address)) return true;
	return isIPv6(address) && !address.includes("%");
}

export function checkServerPlace<T extends ServerPlace>(place: T): T {
	if (
		!isServerAddress(place.address) ||
		typeof place.user !== "string" ||
		!USER_NAME.test(place.user) ||
		!Number.isInteger(place.port) ||
		place.port < 1 ||
		place.port > 65535
	)
		invalid();
	return place;
}

/** The hop with every field checked, or `NeoError("INVALID")`. Returns it with the host key in its normal form. */
export function checkServerHop(hop: ServerHop): ServerHop {
	checkServerPlace(hop);
	const hostKey = checkHostKey(hop.hostKey);
	const { signIn } = hop;
	if (signIn?.kind === "key") keyOf(hop);
	else if (
		signIn?.kind !== "password" ||
		typeof signIn.password !== "function" ||
		typeof signIn.gate !== "string" ||
		signIn.gate === ""
	)
		invalid();
	return { ...hop, hostKey };
}

/** The key of a hop that signs in with one; a password hop has no key file. */
function keyOf(hop: ServerHop): string {
	const key = hop.signIn?.kind === "key" ? hop.signIn.privateKey : undefined;
	if (
		typeof key !== "string" ||
		key.trim() === "" ||
		key.length > KEY_MAX_CHARS ||
		key.includes("\0")
	)
		return invalid();
	return key;
}

/** A host key as `type base64`, exactly: a second line or a comment would be a second known_hosts entry. Returns its normal form. */
export function checkHostKey(hostKey: unknown): string {
	const parsed =
		typeof hostKey === "string" && hostKey.trim().split(/\s+/).length === 2
			? parseHostKey(hostKey)
			: undefined;
	if (!parsed) return invalid();
	return parsed.key;
}

/** Folders in a config line: plain characters only (ssh expands `%`, `~` and `${}` in a path). */
const SAFE_PATH = /^\/[A-Za-z0-9_@+=:,./-]+$/;

/** How a hop signs in and what it trusts. */
type Mode =
	/** The pinned host key, the stored key: sessions, files, tests. */
	| "key"
	/** First contact: records the host key and fails the login without sending any secret. */
	| "probe"
	/** A saved password (D5b): the pinned host key, one try, and the answer over the askpass channel. */
	| "password";

interface HostBlock {
	alias: string;
	place: ServerPlace;
	hostKey: string | null;
	mode: Mode;
	keyFile: string | null;
	knownHostsFile: string;
	/** The line that says how the hop is reached. */
	proxy: string;
	/** Reached through the jump host: its own clock runs while the jump's ssh is still connecting. */
	behindJump?: boolean;
}

const modeOf = (hop: ServerHop): Mode => hop.signIn.kind;

/** What a browser terminal does not need, and each is a way back (design D4). */
const CONFIG_ONLY_OPTIONS: readonly SshOption[] = [
	["PubkeyAuthentication", "yes"],
	["PasswordAuthentication", "no"],
	["KbdInteractiveAuthentication", "no"],
	["GSSAPIAuthentication", "no"],
	["HostbasedAuthentication", "no"],
	["KnownHostsCommand", "none"],
	["Tunnel", "no"],
	// `~.` and friends typed or pasted in the browser must not act on the connection
	["EscapeChar", "none"],
	["CanonicalizeHostname", "no"],
	["PKCS11Provider", "none"],
];

function optionsOf(block: HostBlock): SshOption[] {
	const options = new Map<string, string>([
		...STRICT_LOGIN_OPTIONS,
		...CONFIG_ONLY_OPTIONS,
		...STRICT_TRUST_OPTIONS,
		...STRICT_CLOSED_OPTIONS,
		...STRICT_LINK_OPTIONS,
	]);
	const algorithms = hostKeyAlgorithmsOf(block.hostKey);
	if (algorithms) options.set("HostKeyAlgorithms", algorithms);
	// the outer ssh starts first: with the jump's 10 s it would give up before a silent jump host is named (below `runSsh`'s 15 s)
	if (block.behindJump) options.set("ConnectTimeout", "13");
	if (block.mode === "probe") {
		options.set("StrictHostKeyChecking", "accept-new");
		options.set("PubkeyAuthentication", "no");
		options.delete("IdentitiesOnly");
	}
	if (block.mode === "password") {
		// batch mode switches both password methods off (`sshconnect2.c`)
		options.set("BatchMode", "no");
		options.set("PreferredAuthentications", "password,keyboard-interactive");
		options.set("PubkeyAuthentication", "no");
		options.set("IdentityFile", "none");
		options.set("PasswordAuthentication", "yes");
		options.set("KbdInteractiveAuthentication", "yes");
		// one counter for each of the two methods: no password is asked for a second time by the same one
		options.set("NumberOfPasswordPrompts", "1");
	}
	return [...options];
}

function renderBlock(block: HostBlock): string[] {
	const { place } = block;
	return [
		`Host ${block.alias}`,
		`  HostName ${place.address}`,
		`  Port ${place.port}`,
		`  User ${place.user}`,
		...(block.keyFile ? [`  IdentityFile ${block.keyFile}`] : []),
		`  UserKnownHostsFile ${block.knownHostsFile}`,
		`  ${block.proxy}`,
		...optionsOf(block).map(([name, value]) => `  ${name} ${value}`),
	];
}

interface Plan {
	dir: string;
	dest: {
		place: ServerPlace;
		hostKey: string | null;
		mode: Mode;
	};
	jump?: ServerHop;
}

function renderConfig(plan: Plan): string {
	if (!SAFE_PATH.test(plan.dir)) invalid();
	const jump = plan.jump ? checkServerHop(plan.jump) : undefined;
	const blocks: HostBlock[] = [];
	if (jump)
		blocks.push({
			alias: JUMP,
			place: jump,
			hostKey: jump.hostKey,
			mode: modeOf(jump),
			keyFile: modeOf(jump) === "key" ? join(plan.dir, "jump.key") : null,
			knownHostsFile: join(plan.dir, "jump.known_hosts"),
			proxy: "ProxyJump none",
		});
	blocks.push({
		alias: DEST,
		place: checkServerPlace(plan.dest.place),
		hostKey: plan.dest.hostKey,
		mode: plan.dest.mode,
		keyFile: plan.dest.mode === "key" ? join(plan.dir, "key") : null,
		knownHostsFile: join(plan.dir, "known_hosts"),
		// Not `ProxyJump`: the jump host's ssh then writes into a file of its own (`-E`), so that nothing a destination prints can
		// pass for the jump host's words. ssh runs the line as `$SHELL -c 'exec <line>'`. The folder has plain characters only
		// (`SAFE_PATH`, checked above); `%h` and `%p` are the checked address and port, quoted as ssh quotes them itself.
		proxy: jump
			? `ProxyCommand ssh -E ${join(plan.dir, JUMP_LOG)} -F ${join(plan.dir, "config")} -W '[%h]:%p' ${JUMP}`
			: "ProxyJump none",
		behindJump: Boolean(jump),
	});
	return `${blocks.flatMap((block) => renderBlock(block)).join("\n")}\n`;
}

/**
 * The whole client configuration of one connection to a saved server (golden-tested): the jump host's block first (when there is
 * one), then `neo-dest`. `dir` is the private folder the key and known_hosts files are in.
 */
export function serverSshConfig(ep: ServerEndpoint, dir: string): string {
	const dest = checkServerHop(ep);
	return renderConfig({
		dir,
		dest: { place: dest, hostKey: dest.hostKey, mode: modeOf(dest) },
		jump: ep.jump,
	});
}

/** The askpass of the one ssh process a folder with a saved password is for. */
export interface ServerAskpass {
	/** The whole environment that ssh gets (paths only, no secret, and no `SHELL`). */
	env: Record<string, string>;
	/** Told the ssh that was started: its askpass and its jump's are answered, and `kill` ends it after a refusal. */
	started(pid: number | undefined, kill: () => void): void;
	outcome(): ChannelOutcome;
	/** `text` without the passwords that were handed out. */
	scrub(text: string): string;
}

export interface ServerSshFiles {
	/** The generated `ssh_config`: pass it as `-F`. */
	configFile: string;
	/** Set when a hop signs in with a saved password. Such a folder is for one ssh process only. */
	askpass?: ServerAskpass;
	/** What the jump host's ssh said (its file, as far as it is read); "" without a jump. Kept when the folder is gone. */
	jumpSaid(): string;
	/** Ends the channel, overwrites the files with zeros and removes the private folder. Safe to call twice. */
	dispose(): Promise<void>;
}

function readJumpLog(dir: string): string {
	let fd: number | undefined;
	try {
		fd = openSync(join(dir, JUMP_LOG), "r");
		const read = Buffer.alloc(JUMP_LOG_MAX);
		return read.toString("utf8", 0, readSync(fd, read, 0, JUMP_LOG_MAX, 0));
	} catch {
		return "";
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export interface ServerSshOptions {
	/** The parent of a process, for the askpass channel; default: `/proc/<pid>/stat`. */
	parentOf?: (pid: number) => number | null;
	/** The gates of the saved passwords; default: those of this process. */
	gates?: LoginGates;
	/** Told what a login with a saved password came to. */
	report?: (report: ServerAuthReport) => void;
}

/** The whole environment of an ssh with a password hop; undefined: the usual one, for a connection with keys only. */
export function serverSshEnv(
	files: ServerSshFiles,
): Record<string, string> | undefined {
	return files.askpass ? { ...files.askpass.env } : undefined;
}

/** The private folder of one connection, with the askpass channel when a hop has a password. */
async function makeConnectionFolder(
	baseDir: string | undefined,
	build: (dir: string) => { name: string; content: string }[],
	hops: { dest?: Asked; jump?: Asked },
	options: ServerSshOptions,
): Promise<ServerSshFiles> {
	const folder = await makePrivateFolder(baseDir, build);
	const configFile = join(folder.dir, "config");
	let kept: string | undefined;
	const jumpSaid = () => kept ?? readJumpLog(folder.dir);
	// read before the folder goes
	const remove = () => {
		kept ??= readJumpLog(folder.dir);
		return folder.dispose();
	};
	if (!hops.dest && !hops.jump)
		return { configFile, jumpSaid, dispose: remove };
	let pid: number | undefined;
	let taken = false;
	let end = () => {};
	let channel: Awaited<ReturnType<typeof openAskpassChannel>>;
	try {
		channel = await openAskpassChannel({
			dir: folder.dir,
			hops,
			sshPid: () => pid,
			parentOf: options.parentOf ?? procParentOf,
			kill: () => end(),
		});
	} catch (error) {
		await folder.dispose();
		throw error;
	}
	return {
		configFile,
		jumpSaid,
		askpass: {
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				TERM: "xterm-256color",
				...askpassEnv(channel.socketPath),
			},
			started(started, kill) {
				// each hop is answered once: a second ssh would be told its password was refused
				if (taken) throw new Error("one ssh for each connection folder");
				taken = true;
				pid = started;
				end = kill;
			},
			outcome: channel.outcome,
			scrub: channel.scrub,
		},
		dispose() {
			channel.close();
			return remove();
		},
	};
}

/** What the channel needs of a hop that signs in with a password. */
const askedOf = (hop: ServerHop): Asked | undefined =>
	hop.signIn.kind === "password"
		? {
				place: { user: hop.user, address: hop.address },
				password: hop.signIn.password,
			}
		: undefined;

export const knownHostsLine = (place: ServerPlace, hostKey: string): string =>
	`${hostPattern(place.address, place.port)} ${hostKey}\n`;

const runtimeBase = (baseDir?: string): string =>
	baseDir ?? process.env.RUNTIME_DIRECTORY?.split(":")[0] ?? tmpdir();

/** A private folder (0700, `neo-srv-*`) with these files (0600 at creation), shredded by `dispose`. */
async function makePrivateFolder(
	baseDir: string | undefined,
	build: (dir: string) => { name: string; content: string }[],
): Promise<{ dir: string; files: string[]; dispose(): Promise<void> }> {
	const dir = await mkdtemp(join(runtimeBase(baseDir), "neo-srv-"));
	const files: string[] = [];
	try {
		await chmod(dir, 0o700);
		for (const { name, content } of build(dir)) {
			const file = join(dir, name);
			files.push(file);
			await writeFile(file, content, { flag: "wx", mode: 0o600 });
		}
	} catch (error) {
		await shred(dir, files);
		throw error;
	}
	let disposed: Promise<void> | undefined;
	return {
		dir,
		files,
		dispose() {
			disposed ??= shred(dir, files);
			return disposed;
		},
	};
}

const withNewline = (key: string): string =>
	key.endsWith("\n") ? key : `${key}\n`;

/** The files the config of a hop's block names: the pinned host key, and the key when the hop signs in with one. */
const hopFiles = (prefix: string, hop: ServerHop) => [
	...(hop.signIn.kind === "key"
		? [{ name: `${prefix}key`, content: withNewline(keyOf(hop)) }]
		: []),
	{
		name: `${prefix}known_hosts`,
		content: knownHostsLine(hop, hop.hostKey),
	},
	// made here so that it is 0600 and goes with the folder; the jump's ssh appends to it
	...(prefix === "jump." ? [{ name: JUMP_LOG, content: "" }] : []),
];

/**
 * The files of one connection: the config, the key, the known_hosts file with the one pinned host key, and the same two for the
 * jump host. A hop with a saved password has no key file, and the folder then holds the askpass channel: it is for one ssh
 * process. All refused values are refused here, before a folder exists.
 */
export async function makeServerSshFiles(
	ep: ServerEndpoint,
	baseDir?: string,
	options: ServerSshOptions = {},
): Promise<ServerSshFiles> {
	const dest = checkServerHop(ep);
	const jump = ep.jump ? checkServerHop(ep.jump) : undefined;
	return makeConnectionFolder(
		baseDir,
		(dir) => [
			...hopFiles("", dest),
			...(jump ? hopFiles("jump.", jump) : []),
			{
				name: "config",
				content: serverSshConfig({ ...dest, ...(jump ? { jump } : {}) }, dir),
			},
		],
		{ dest: askedOf(dest), jump: jump ? askedOf(jump) : undefined },
		options,
	);
}

/** What one ssh call does: a shell (login or one command, with a terminal), one command without, or the sftp subsystem. */
export type ServerSshCall =
	| { tty: true; remote?: string }
	| { tty: false; remote: string }
	| { subsystem: "sftp" };

/**
 * The argv of one `ssh` call to a saved server: the generated config, then the call. Nothing else is on the command line: no key,
 * no `-o`, no path but the config's. `--` keeps the alias from being read as an option. `remote` is a string the remote shell
 * reads (build it with `remoteCommand`).
 */
export function serverSshArgs(
	files: Pick<ServerSshFiles, "configFile">,
	call: ServerSshCall,
): string[] {
	const head = ["-F", files.configFile];
	if ("subsystem" in call) return [...head, "-s", "--", DEST, call.subsystem];
	return [
		...head,
		call.tty ? "-tt" : "-T",
		"--",
		DEST,
		...(call.remote === undefined ? [] : [call.remote]),
	];
}

// ---- Failures ----------------------------------------------------------------------------------------------------------------

/** The login methods ssh knows: a server may list any word, and only these are repeated. */
const METHODS = [
	"publickey",
	"password",
	"keyboard-interactive",
	"hostbased",
	"gssapi-with-mic",
	"gssapi-keyex",
];

export function loginMethodsOf(stderr: string): string[] {
	const list = /Permission denied \(([a-z][a-z,-]*)\)/i.exec(stderr)?.[1] ?? "";
	return list
		.toLowerCase()
		.split(",")
		.filter((method) => METHODS.includes(method));
}

const printable = (text: string): string =>
	text.replace(/[^\x20-\x7e\n]/g, "?");

/** Why the saved password of a hop did not sign in. */
export interface LoginRefusal {
	reason: PasswordRefusal;
}

/**
 * A saved password that did not sign in (`refusal`), or was not there any more when ssh asked for it (`"changed"`). The message
 * holds neither the password nor anything ssh printed.
 */
export class ServerSignInError extends RemoteError {
	constructor(
		hop: "dest" | "jump",
		readonly refusal: LoginRefusal | "changed",
	) {
		super(
			"auth",
			refusal === "changed"
				? "the sign-in was changed"
				: `the saved password was refused (${refusal.reason})`,
			hop,
		);
		this.name = "ServerSignInError";
	}
}

/** A hop as far as a failure needs it: `signIn` says whether it has a saved password. */
type FailedHop = ServerPlace & { signIn?: ServerSignIn };

/**
 * Whether the first thing that was printed is ssh's own refusal of this hop's login. The same words further down are a session's
 * or a command's output, and must not mark a saved password as refused.
 */
function refusedFirst(stderr: string, hop: ServerPlace): boolean {
	const first = stderr
		.split("\n")
		.map((line) => line.trim())
		.find(
			(line) => line !== "" && line !== "Permission denied, please try again.",
		);
	const own = `${hop.user}@${hop.address}: Permission denied (`;
	return first?.toLowerCase().startsWith(own.toLowerCase()) ?? false;
}

/** How ssh words a connection that ended while it was logging in (in a session it says `closed by remote host`). */
const ENDED_AT_LOGIN =
	/^(?:Connection (?:closed|reset) by|Received disconnect from|Disconnected from) \S+ port \d+/;

/** What only an ssh says that was in its session, so its login was taken. */
const IN_SESSION =
	/^(?:Connection to \S+ closed by remote host\.|client_loop: |Timeout, server \S+ not responding)/m;

const firstSaid = (text: string): string =>
	text
		.split("\n")
		.map((line) => line.trim())
		.find(
			(line) => line !== "" && line !== "Permission denied, please try again.",
		) ?? "";

/**
 * Whether ssh ended without anything showing that the login was taken: it failed, neod's command did not run and no words of
 * an ssh that was in its session stand in `said` (that hop's ssh). With its password handed over, that counts as refused:
 * a server may just hang up on a password it does not take, in words that cannot be listed.
 */
export const hungUp = (
	ended: { code: number | null; stderr: string; ran: boolean },
	said: string,
): boolean =>
	ended.code === 255 &&
	!ended.ran &&
	!/request failed on channel/i.test(ended.stderr) &&
	!EXPIRED_PASSWORD.test(ended.stderr) &&
	!IN_SESSION.test(said.replaceAll("\r", ""));

/** The answer to a password that is being typed, when it did not get its owner in. It counts against the limit of tries. */
export class TypedPasswordError extends NeoError {}

/** The same for a server that said nothing more: neod's own limit stopped the call. */
export const silentAfterTyped = (name: string): TypedPasswordError =>
	new TypedPasswordError(
		"UNAVAILABLE",
		`${name} did not answer after the password. neod cannot tell whether it was right.`,
	);

/** The hop a password was last handed to, as far as can be told: the jump host until the destination has asked. */
const waitingHop = (seen?: ChannelOutcome): "dest" | "jump" | undefined => {
	if (seen?.dest === "answered") return "dest";
	return seen?.jump === "answered" && seen.dest === "not-asked"
		? "jump"
		: undefined;
};

export const closedAfterTyped = (name: string): TypedPasswordError =>
	new TypedPasswordError(
		"UNAVAILABLE",
		`${name} closed the connection after the password, before the login. The password may be wrong, or the connection broke.`,
	);

/**
 * What ssh printed when it could not run a call to a saved server, as one failure with the hop it belongs to
 * (`classifySshFailure` plus the jump host). `stderr` is the destination's ssh; `jumpSaid` is the file of the jump host's ssh,
 * the only place a failure is taken to be the jump host's from. A server behind a jump host that cannot be reached is its
 * `stdio forwarding failed`.
 *
 * Both hops run at `LogLevel ERROR`, so through a jump ssh says no more than that: why the channel failed (`open failed`) is
 * logged below that level.
 *
 * `outcome` is what the askpass channel saw, and it wins over what ssh printed (a jump host that was ended looks like a server
 * that cannot be reached from it). `Permission denied` on a hop with a password is that password's refusal.
 */
export function classifyServerFailure(
	stderr: string,
	hops: { dest: FailedHop; jump?: FailedHop },
	outcome?: ChannelOutcome,
	jumpSaid = "",
): RemoteError {
	const hasPassword = (hop: "dest" | "jump") =>
		hops[hop]?.signIn?.kind === "password";
	if (outcome) {
		for (const hop of ["jump", "dest"] as const) {
			const seen = outcome[hop];
			if (typeof seen === "object" && hasPassword(hop))
				return new ServerSignInError(hop, {
					reason: seen.refused,
				});
		}
		for (const hop of ["jump", "dest"] as const)
			if (outcome[hop] === "sign-in-changed")
				return new ServerSignInError(hop, "changed");
		// the password was handed over and the first thing ssh says is that the connection ended at the login
		const [closed, said] =
			outcome.dest === "answered"
				? (["dest", stderr] as const)
				: outcome.jump === "answered" && outcome.dest === "not-asked"
					? (["jump", jumpSaid] as const)
					: ([undefined, ""] as const);
		if (closed && hasPassword(closed) && ENDED_AT_LOGIN.test(firstSaid(said)))
			return new ServerSignInError(closed, {
				reason: TOO_MANY.test(said) ? "password" : "closed",
			});
	}
	const failure = classifyPlain(stderr, jumpSaid);
	if (failure.kind !== "auth") return failure;
	const hop = failure.hop === "jump" ? "jump" : "dest";
	if (!hasPassword(hop)) return failure;
	// the destination's stream also carries what a server or a command prints
	if (hop === "dest" && !refusedFirst(stderr, hops.dest))
		return new RemoteError("failed", failure.message, hop);
	return new ServerSignInError(hop, {
		reason: outcome?.[hop] === "answered" ? "password" : "not-offered",
	});
}

/**
 * The failure as ssh told it. The jump host's ssh writes into a file of its own, so what stands in `stderr` is the
 * destination's, however it reads: a server can print any words, and they never count against the jump host.
 */
function classifyPlain(stderr: string, jumpSaid: string): RemoteError {
	// ssh ends its lines with `\r\n`
	const clean = (said: string) => printable(said.replaceAll("\r", ""));
	const own = classifySshFailure(clean(stderr));
	if (/stdio forwarding failed/i.test(jumpSaid))
		return new RemoteError(
			"unreachable",
			"the jump host could not open the connection",
			"from-jump",
		);
	if (jumpSaid.trim() !== "") {
		const jump = classifySshFailure(clean(jumpSaid));
		// words neod does not know are the jump's too, unless the destination got far enough to refuse something itself
		if (
			jump.kind !== "failed" ||
			(own.kind !== "auth" && own.kind !== "host-key-changed")
		)
			return new RemoteError(jump.kind, jump.message, "jump");
	}
	return new RemoteError(own.kind, own.message, "dest");
}

/** What stands where a server's own words would. */
export const NOT_SHOWN = "what it said is not shown for a password sign-in";

/** ssh's own words for a connection that did not get through, as neod repeats them. */
const SSH_PHRASES = [
	"Connection refused",
	"Connection timed out",
	"Operation timed out",
	"Connection reset",
	"Connection closed",
	"timed out",
	"No route to host",
	"Could not resolve hostname",
	"Name or service not known",
	"Network is unreachable",
	"Host is down",
];

function ownWords({ kind, message }: RemoteError): string {
	if (kind === "host-key-changed") return "its host key changed";
	if (kind === "auth") {
		const methods = loginMethodsOf(message).join(",");
		return methods ? `Permission denied (${methods})` : "Permission denied";
	}
	if (kind !== "unreachable") return NOT_SHOWN;
	const said = message.toLowerCase();
	return (
		SSH_PHRASES.find((phrase) => said.includes(phrase.toLowerCase())) ??
		"the server cannot be reached"
	);
}

/**
 * A server that may have a password can send it back in any shape, so a failure of its connection says only what neod made
 * of it: its kind, ssh's own phrase for it, the login methods. The sentences neod wrote itself stay.
 */
export function withoutServerWords(failure: RemoteError): RemoteError {
	if (failure instanceof ServerSignInError || failure.hop === "from-jump")
		return failure;
	return new RemoteError(failure.kind, ownWords(failure), failure.hop);
}

/** The names the owner knows the hops by (`web-02`, `bastion`) in the words of design section 6. */
export interface ServerWords {
	name: string;
	address: string;
	port: number;
	user: string;
	jumpName?: string;
	/** The account on the jump host: a refusal there is about this one, not about `user`. */
	jumpUser?: string;
}

const reasonOf = (message: string): string =>
	/timed out/i.test(message)
		? "connection timed out after 10 s"
		: message.replace(/^connect to host \S+ port \d+: /i, "").toLowerCase();

/** The sentences of design section 6 for a saved password; `who` and `account` are the hop's. */
function signInText(
	refusal: LoginRefusal | "changed",
	who: string,
	account: string,
): NeoError {
	if (refusal === "changed")
		return new NeoError(
			"CONFLICT",
			`The sign-in of ${who} was changed. Try again.`,
		);
	const sentence: Record<PasswordRefusal, string> = {
		password: `${who} refused the saved password for ${account}. neod will not try it again until you enter the password (Servers › ${who} › Sign-in). Your sessions in tmux keep running on the server.`,
		otp: `${who} asks for a one-time code at every login. neod does not answer such questions and did not send your password to it.`,
		change: `${who} asks to change the password of ${account}. Change it on the server first (for example from another terminal), then enter the new one here.`,
		other: `${who} asked a question at login that neod does not answer. neod did not answer it.`,
		"not-offered": `${who} does not accept passwords for ${account}. Sign in with a key.`,
		closed: `${who} closed the connection after the password for ${account}, before the login. neod will not try the saved password again until you enter it or choose "Try the saved password again" (Servers › ${who} › Sign-in): the password may be wrong, or the connection broke. Your sessions in tmux keep running on the server.`,
		silent: `${who} did not answer after the password for ${account}. neod will not try the saved password again until you enter it or choose "Try the saved password again" (Servers › ${who} › Sign-in): neod cannot tell whether it was taken. Your sessions in tmux keep running on the server.`,
	};
	return new NeoError("UNAVAILABLE", sentence[refusal.reason]);
}

/** The sentence for a failure (design section 6). `error` is what `classifyServerFailure` returned. */
export function serverFailureText(
	error: RemoteError,
	words: ServerWords,
): NeoError {
	const { name, address, port, user, jumpName } = words;
	const hopName = error.hop === "jump" ? (jumpName ?? "the jump host") : name;
	if (error instanceof ServerSignInError)
		return signInText(
			error.refusal,
			hopName,
			error.hop === "jump" ? (words.jumpUser ?? "its account") : user,
		);
	if (error.kind === "host-key-changed")
		return new NeoError(
			"CONFLICT",
			`${hopName} answered with a different host key than the one you trusted. neod did not connect. If the server was reinstalled or its keys were changed, compare the new fingerprint and trust it in Servers › ${hopName}. Otherwise someone may be between neod and the server.`,
		);
	if (error.kind === "host-key-unknown")
		return new NeoError(
			"CONFLICT",
			`Trust ${hopName}'s host key first (Servers › ${hopName}).`,
		);
	if (error.kind === "auth") {
		const methods = loginMethodsOf(error.message);
		const who = error.hop === "jump" ? (jumpName ?? "the jump host") : name;
		const account =
			error.hop === "jump" ? (words.jumpUser ?? "its account") : user;
		// `keyboard-interactive` alone is how an ordinary PAM server takes a password; a key login learns no more than that
		if (
			!methods.includes("publickey") &&
			(methods.includes("password") || methods.includes("keyboard-interactive"))
		)
			return new NeoError(
				"UNAVAILABLE",
				`${who} does not accept keys for ${account}, only a password. Sign in with a saved password, or enable public key login on the server (PubkeyAuthentication yes) and set up neod's key.`,
			);
		return new NeoError(
			"UNAVAILABLE",
			`${who} refused neod's key for ${account}. Add the key on the server (Servers › ${who} › Sign-in) or set it up with the password.`,
		);
	}
	if (error.kind === "unreachable") {
		const reason = reasonOf(error.message);
		if (error.hop === "jump")
			return new NeoError(
				"UNAVAILABLE",
				`The jump host ${jumpName ?? "(jump)"} cannot be reached: ${reason}.`,
			);
		// ssh tells no reason here, so none is given
		if (error.hop === "from-jump")
			return new NeoError(
				"UNAVAILABLE",
				`${jumpName ?? "The jump host"} was reached, but ${name} cannot be reached from it: ${jumpName ?? "the jump host"} could not open the connection.`,
			);
		return new NeoError(
			"UNAVAILABLE",
			`${name} (${address}:${port}) cannot be reached: ${reason}.`,
		);
	}
	return new NeoError(
		"UNAVAILABLE",
		`ssh to ${hopName} failed: ${error.message}`,
	);
}

/**
 * The failure of one ssh of a folder that has ended (`code` null: it was ended), with nothing secret in it; undefined when ssh
 * itself got through. What the askpass channel refused counts whatever the status says: the ssh that asked was ended.
 */
export function sshFailureOf(
	hops: { dest: FailedHop; jump?: FailedHop },
	files: ServerSshFiles,
	ended: { code: number | null; stderr: string },
): RemoteError | undefined {
	const outcome = files.askpass?.outcome();
	const refused =
		outcome &&
		[outcome.dest, outcome.jump].some(
			(seen) => typeof seen === "object" || seen === "sign-in-changed",
		);
	if (!refused && ended.code !== 255) return undefined;
	return failureIn(ended.stderr, hops, files);
}

/**
 * The failure in what ssh of this folder printed (what its askpass channel saw wins). With a saved password on the connection
 * it says nothing the server wrote (`withoutServerWords`).
 */
export function failureIn(
	stderr: string,
	hops: { dest: FailedHop; jump?: FailedHop },
	files: ServerSshFiles,
): RemoteError {
	const failure = classifyServerFailure(
		stderr,
		hops,
		files.askpass?.outcome(),
		files.jumpSaid(),
	);
	if (!files.askpass) return failure;
	// a jump host that signs in with a key never had a password: the destination's passes it unread
	if (failure.hop === "jump" && hops.jump?.signIn?.kind !== "password")
		return failure;
	return withoutServerWords(failure);
}

// ---- One try, and the login gate (design D5b) --------------------------------------------------------------------------------

/** The hops that sign in with a saved password, the jump first. */
function passwordHops(hops: { dest: FailedHop; jump?: FailedHop }) {
	return (["jump", "dest"] as const).flatMap((hop) => {
		const signIn = hops[hop]?.signIn;
		return signIn?.kind === "password" ? [{ hop, gate: signIn.gate }] : [];
	});
}

const gateNames = (hops: { dest: FailedHop; jump?: FailedHop }): string[] =>
	passwordHops(hops).map(({ gate }) => gate);

const hopOfGate = (
	hops: { dest: FailedHop; jump?: FailedHop },
	gate: string,
): "dest" | "jump" =>
	passwordHops(hops).find((hop) => hop.gate === gate)?.hop ?? "dest";

/** The hop with a password getter that gives nothing once the password was refused, also to an ssh that is already running. */
export function guardedHop<T extends ServerHop>(
	hop: T,
	gates: LoginGates = loginGates,
): T {
	const { signIn } = hop;
	if (signIn.kind !== "password") return hop;
	const { password, gate } = signIn;
	return {
		...hop,
		signIn: {
			kind: "password",
			password: () => (gates.refused(gate) ? null : password()),
			gate,
		},
	};
}

/** Both hops guarded (`guardedHop`): every ssh is built from this. */
export function guardedEndpoint(
	ep: ServerEndpoint,
	gates?: LoginGates,
): ServerEndpoint {
	return {
		...guardedHop(ep, gates),
		...(ep.jump ? { jump: guardedHop(ep.jump, gates) } : {}),
	};
}

/** What an OpenSSH server says, after a login, when the account's password has expired. */
export const EXPIRED_PASSWORD =
	/password change required|password has expired/i;
const TOO_MANY = /Too many authentication failures/i;
const DENIED = /^\S+@\S+: Permission denied \(/;

/**
 * What an ssh that was run as the login check says about the gates, read in this order: a refused password; neod's own command
 * ran; the password has expired; the login worked though no command did (a server without a shell for commands); anything else
 * (no login, so the gates stay closed). `ran`: neod's command said it ran.
 */
function loginOutcome(
	hops: { dest: FailedHop; jump?: FailedHop },
	files: ServerSshFiles,
	ended: { code: number; stdout: string; stderr: string; ran: boolean },
): LoginOutcome {
	const asked = passwordHops(hops);
	const seen = files.askpass?.outcome();
	// neod's own command says nothing that looks like this: ssh's denial counts wherever it stands
	const denial =
		ended.code === 255
			? ended.stderr
					.split("\n")
					.map((line) => line.trim())
					.find((line) => DENIED.test(line))
			: undefined;
	let failure = sshFailureOf(hops, files, {
		code: ended.code,
		stderr: denial ?? ended.stderr,
	});
	// A server that allows very few tries ends the connection without saying `Permission denied`. It is charged to the hop whose
	// ssh said it, and only when that hop's password had been sent.
	const said = TOO_MANY.test(files.jumpSaid())
		? "jump"
		: TOO_MANY.test(ended.stderr)
			? "dest"
			: undefined;
	if (
		!(failure instanceof ServerSignInError) &&
		ended.code === 255 &&
		said &&
		asked.some(({ hop }) => hop === said) &&
		seen?.[said] === "answered"
	)
		failure = new ServerSignInError(said, { reason: "password" });

	// the hop whose password was handed over last and whose login the ending may be about
	const last =
		seen?.dest === "answered"
			? "dest"
			: seen?.jump === "answered" && failure?.hop === "jump"
				? "jump"
				: undefined;
	if (
		last &&
		!(failure instanceof ServerSignInError) &&
		asked.some(({ hop }) => hop === last) &&
		hungUp(ended, last === "jump" ? files.jumpSaid() : ended.stderr)
	)
		failure = new ServerSignInError(last, { reason: "closed" });
	const waiting = waitingHop(seen);
	if (
		!(failure instanceof ServerSignInError) &&
		ended.code === -1 &&
		ended.stdout === "" &&
		waiting &&
		asked.some(({ hop }) => hop === waiting)
	)
		failure = new ServerSignInError(waiting, { reason: "silent" });

	/** The jump's gate, when its password got it through and what failed is further on. */
	const through = (failed: RemoteError["hop"]) =>
		asked
			.filter(
				({ hop }) =>
					hop === "jump" && failed !== "jump" && seen?.jump === "answered",
			)
			.map(({ gate }) => gate);
	const refused = (hop: "dest" | "jump", refusal: LoginRefusal) => ({
		open: through(hop),
		refused: {
			gate: asked.find((a) => a.hop === hop)?.gate ?? "",
			refusal,
		},
	});
	const opened = { open: asked.map(({ gate }) => gate) };

	if (failure instanceof ServerSignInError) {
		if (failure.refusal !== "changed")
			return refused(failure.hop === "jump" ? "jump" : "dest", failure.refusal);
	} else {
		if (ended.ran) return opened;
		if (
			EXPIRED_PASSWORD.test(ended.stderr) &&
			asked.some((a) => a.hop === "dest")
		)
			return refused("dest", { reason: "change" });
		if (
			(ended.code !== 255 && ended.code !== -1) ||
			/request failed on channel/i.test(ended.stderr)
		)
			return opened;
	}
	const why = failure ?? new RemoteError("failed", "no answer in time", "dest");
	return { open: through(why.hop), failed: why };
}

/** Hands a report to the resolver; its own trouble is not the connection's. */
function tell(
	report: ServerSshOptions["report"],
	what: ServerAuthReport | undefined,
): void {
	if (!what) return;
	try {
		report?.(what);
	} catch {
		// the gate holds either way
	}
}

const refusalReport = (
	hop: "dest" | "jump",
	{ reason }: LoginRefusal,
): ServerAuthReport => ({
	hop,
	result: "refused",
	reason,
});

/** `gates.pass` with the report (made before anyone who waits goes on), and a refusal as the sign-in failure of its hop. */
async function passGates(
	hops: { dest: FailedHop; jump?: FailedHop },
	options: ServerSshOptions,
	check: () => Promise<LoginOutcome>,
): Promise<void> {
	const gates = options.gates ?? loginGates;
	try {
		await gates.pass(gateNames(hops), async () => {
			const outcome = await check();
			const { refused, open } = outcome;
			const all = passwordHops(hops);
			if (refused)
				tell(
					options.report,
					refusalReport(hopOfGate(hops, refused.gate), refused.refusal),
				);
			else if (all.every(({ gate }) => open.includes(gate)))
				tell(options.report, {
					hop: all.at(-1)?.hop ?? "dest",
					result: "ok",
				});
			return outcome;
		});
	} catch (error) {
		if (error instanceof LoginRefused)
			throw new ServerSignInError(hopOfGate(hops, error.gate), error.refusal);
		throw error;
	}
}

/**
 * What an ssh that was not the login check says when it has ended (`code` null: it was ended): a refused password is marked and
 * reported; any other failure of ssh closes the gates again, so that the next call checks the login first.
 */
export function noteSshEnded(
	hops: { dest: FailedHop; jump?: FailedHop },
	options: ServerSshOptions,
	files: ServerSshFiles,
	/** `stopped`: ssh was stopped (by neod or the owner) before anything came back from the far side. */
	ended: { code: number | null; stderr: string; stopped: boolean },
): ServerSignInError | undefined {
	const names = gateNames(hops);
	if (names.length === 0) return;
	const gates = options.gates ?? loginGates;
	let failure = sshFailureOf(hops, files, ended);
	// stopped with the password handed over and nothing back: neod cannot know what the server made of it
	const waiting = waitingHop(files.askpass?.outcome());
	if (
		!(failure instanceof ServerSignInError) &&
		ended.stopped &&
		waiting &&
		passwordHops(hops).some(({ hop }) => hop === waiting)
	)
		failure = new ServerSignInError(waiting, { reason: "silent" });
	if (failure instanceof ServerSignInError && failure.refusal !== "changed") {
		const hop = failure.hop === "jump" ? "jump" : "dest";
		const gate = passwordHops(hops).find((a) => a.hop === hop)?.gate;
		if (gate && gates.refuse(gate, failure.refusal))
			tell(options.report, refusalReport(hop, failure.refusal));
		return failure;
	} else if (ended.code === 255 || EXPIRED_PASSWORD.test(ended.stderr))
		gates.close(names);
}

/** neod's command of the login check, and what it prints. */
const LOGIN_MARKER = "neod-login:ok";
const LOGIN_TIMEOUT_MS = 30_000;

/**
 * Returns when a call to this endpoint may start. A connection with a saved password whose gate is closed logs in once first,
 * with an ssh of its own that runs a `printf`; calls that come meanwhile wait for it. Throws the sign-in failure of a refused
 * password, or why the login could not be checked.
 */
export async function passServerLogin(
	ep: ServerEndpoint,
	deps: ServerSshDeps,
): Promise<void> {
	const hops = { dest: ep, ...(ep.jump ? { jump: ep.jump } : {}) };
	await passGates(hops, deps, async () => {
		const files = await makeServerSshFiles(
			guardedEndpoint(ep, deps.gates),
			deps.baseDir,
			deps,
		);
		try {
			const remote = remoteCommand("printf", "%s\\n", LOGIN_MARKER);
			const result = await execServerSsh(
				files,
				serverSshArgs(files, { tty: false, remote }),
				deps,
				{ timeoutMs: LOGIN_TIMEOUT_MS },
			);
			return loginOutcome(hops, files, {
				...result,
				ran: result.stdout.includes(LOGIN_MARKER),
			});
		} finally {
			await files.dispose().catch(() => undefined);
		}
	});
}

/** One ssh that has run to its end, with the files (now gone) it ran with. */
interface SshRun {
	files: ServerSshFiles;
	result: ServerExecResult;
}

/**
 * For a call that is its own login check (first contact, key setup, the first call of a test): with a closed gate it runs alone
 * and tells what the gate needs; otherwise it runs like any other call. Throws only when another call's check keeps it from
 * starting.
 */
export async function callAsLoginCheck<T extends SshRun>(
	hops: { dest: FailedHop; jump?: FailedHop },
	options: ServerSshOptions,
	call: () => Promise<T>,
	ran: (stdout: string) => boolean,
): Promise<T> {
	let made: { run: T } | undefined;
	try {
		await passGates(hops, options, async () => {
			const run = await call();
			made = { run };
			return loginOutcome(hops, run.files, {
				...run.result,
				ran: ran(run.result.stdout),
			});
		});
	} catch (error) {
		// what this call's own check refused is its answer, also when ssh did not end with 255 (an expired password)
		if (!made || error instanceof ServerSignInError) throw error;
	}
	if (made) return made.run;
	const run = await call();
	const noted = noteSshEnded(hops, options, run.files, {
		...run.result,
		stopped: run.result.code === -1 && run.result.stdout === "",
	});
	// ssh's own output says nothing of a stop, so the caller could not tell it from a slow command
	if (noted && noted.refusal !== "changed" && noted.refusal.reason === "silent")
		throw noted;
	return run;
}

// ---- First contact -----------------------------------------------------------------------------------------------------------

/** What `exec` of a seam returns: a program that ran to its end. */
export interface ServerExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface ServerSshDeps extends ServerSshOptions {
	/**
	 * Runs a program to the end without a terminal (`runSsh`). `ssh` is the program; the arguments are the whole call. With a
	 * saved password it is given ssh's environment and told to say which process it started.
	 */
	exec(
		file: string,
		args: string[],
		options?: SshRunOptions,
	): Promise<ServerExecResult>;
	/** Where the private folder is made (default: `RUNTIME_DIRECTORY`, else the temp folder). */
	baseDir?: string;
}

/** One ssh of a folder that runs to its end: with a saved password, in its environment and known to its channel. */
export function execServerSsh(
	files: ServerSshFiles,
	args: string[],
	deps: ServerSshDeps,
	options: Pick<SshRunOptions, "timeoutMs" | "maxBytes"> = {},
): Promise<ServerExecResult> {
	const { askpass } = files;
	if (!askpass)
		return options.maxBytes === undefined
			? deps.exec("ssh", args)
			: deps.exec("ssh", args, { maxBytes: options.maxBytes });
	return deps.exec("ssh", args, {
		...options,
		env: askpass.env,
		started: askpass.started,
	});
}

export interface HostKeyProbe {
	/** The one host key the server presented; null when there was none (see `error`). */
	hostKey: RemoteHostKey | null;
	/** The login methods the server offers (`publickey`, `password`, ...), from its refusal. */
	authMethods: string[];
	/** Why the server could not be reached or answered with something neod does not accept; null when the key was read. */
	error: RemoteError | null;
}

const NOT_ACCEPTED = "an answer neod does not accept";

/**
 * First contact with a server (D6): ssh connects with its own empty known_hosts file, `StrictHostKeyChecking accept-new` and every
 * login method off, so it records the host key after the key exchange and then fails the login without sending any secret. The
 * one recorded key and the methods of the refusal are what comes back. This works through a jump host (its pinned key is checked
 * strictly), where `ssh-keyscan` from here could not reach the server. A jump host with a saved password signs in with it over
 * the askpass channel; the server itself is asked with nothing.
 */
export async function probeServerHostKey(
	target: ServerPlace & { jump?: ServerHop },
	deps: ServerSshDeps,
): Promise<HostKeyProbe> {
	const place = checkServerPlace({
		address: target.address,
		port: target.port,
		user: target.user,
	});
	const jump = target.jump ? checkServerHop(target.jump) : undefined;
	const hops = { dest: place, ...(jump ? { jump } : {}) };
	const call = async () => {
		const guarded = jump ? guardedHop(jump, deps.gates) : undefined;
		const files = await makeConnectionFolder(
			deps.baseDir,
			(dir) => [
				{ name: "known_hosts", content: "" },
				...(guarded ? hopFiles("jump.", guarded) : []),
				{
					name: "config",
					content: renderConfig({
						dir,
						dest: { place, hostKey: null, mode: "probe" },
						jump: guarded,
					}),
				},
			],
			{ jump: guarded ? askedOf(guarded) : undefined },
			deps,
		);
		try {
			const result = await execServerSsh(
				files,
				["-F", files.configFile, "-T", "--", DEST, "true"],
				deps,
			);
			const recorded = (
				await readFile(
					join(dirname(files.configFile), "known_hosts"),
					"utf8",
				).catch(() => "")
			)
				.split("\n")
				.filter((line) => line.trim() !== "");
			return { files, result, recorded };
		} finally {
			await files.dispose().catch(() => undefined);
		}
	};
	let run: Awaited<ReturnType<typeof call>>;
	try {
		run = await callAsLoginCheck(hops, deps, call, () => false);
	} catch (error) {
		// the jump host's password was refused, or its login could not be checked, in another call
		if (!(error instanceof RemoteError)) throw error;
		return { hostKey: null, authMethods: [], error };
	}
	const { files, result, recorded } = run;
	const failure = failureIn(result.stderr, hops, files);
	const methods = loginMethodsOf(result.stderr);
	// with no host key there was no login at the server: a refusal then is the jump host's, and so are its methods
	if (recorded.length === 0)
		return {
			hostKey: null,
			authMethods: [],
			error:
				result.code === 0
					? new RemoteError("failed", NOT_ACCEPTED, "dest")
					: failure,
		};
	const keys = recorded.map((line) => {
		const [, type, blob] = line.trim().split(/\s+/);
		return type && blob ? parseHostKey(`${type} ${blob}`) : undefined;
	});
	const first = keys[0];
	if (recorded.length !== 1 || !first)
		return {
			hostKey: null,
			authMethods: [],
			error: new RemoteError("failed", NOT_ACCEPTED, "dest"),
		};
	// The refusal of the login is what this call is made to get; anything else after the key exchange is told with the key
	return {
		hostKey: first,
		authMethods: methods,
		error:
			result.code === 0 || (failure.kind === "auth" && methods.length > 0)
				? null
				: failure,
	};
}

export { askedOf, hopFiles, makeConnectionFolder, renderConfig };
