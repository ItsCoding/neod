import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	hostKeyChangedText,
	NeoError,
	type PasswordRefusal,
	passwordRefusalText,
	sshResetInUse,
	sshTrouble,
} from "@neo/shared";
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
	LoginWaitEnded,
	type LoginWaiter,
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
export const SERVER_ALIAS = DEST;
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
export const SAFE_PATH = /^\/[A-Za-z0-9_@+=:,./-]+$/;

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
	behindJump?: Mode;
	/** The file a password hop's ssh leaves once the server took its login. */
	mark: string;
}

/** `dest.in` and `jump.in`: made by ssh, never by neod, so that a new folder has none. */
const markOf = (dir: string, hop: "dest" | "jump") => join(dir, `${hop}.in`);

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
	// the outer ssh starts first: with the jump's 10 s it would give up before a silent jump host is named (below `runSsh`'s 15 s).
	// A jump host with a saved password may take its whole sign-in limit, and this clock runs all that time: on top come the
	// jump's connect before the question (its 10 s) and the server's banner after it (5 s).
	if (block.behindJump)
		options.set(
			"ConnectTimeout",
			block.behindJump === "password"
				? String((LOGIN_LIMIT_MS * BEHIND_PASSWORD_JUMP) / 1000)
				: "13",
		);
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
		// the mark (design D5b): ssh runs this only once the login was accepted (`ssh.c` `ssh_session2`, also with `-W`), as
		// `$SHELL -c <line>`; neod gives ssh no `SHELL`, so `/bin/sh`. The line holds nothing but the generated folder
		// (`SAFE_PATH`: no `%`, nothing a shell reads). Standard error first: a file that cannot be made says nothing.
		options.set("PermitLocalCommand", "yes");
		options.set("LocalCommand", `: 2>/dev/null >${block.mark}`);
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
			mark: markOf(plan.dir, "jump"),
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
		behindJump: jump ? modeOf(jump) : undefined,
		mark: markOf(plan.dir, "dest"),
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
	/**
	 * Told the ssh that was started: its askpass and its jump's are answered, and `kill` ends it after a refusal or at the
	 * sign-in limit.
	 */
	started(pid: number | undefined, kill: () => void): void;
	/** Resolves once every saved password of this ssh has its login; a call's own time limit counts from then. */
	signedIn?: Promise<void>;
	/** Whether neod ended this ssh because its sign-in took too long. */
	overdue(): boolean;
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
	/** Whether this hop's ssh left its mark: a saved password of it was accepted. Kept when the folder is gone. */
	loggedIn(hop: "dest" | "jump"): boolean;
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

export interface ServerSshOptions extends LoginWaiter {
	/** The parent of a process, for the askpass channel; default: `/proc/<pid>/stat`. */
	parentOf?: (pid: number) => number | null;
	/** The gates of the saved passwords; default: those of this process. */
	gates?: LoginGates;
	/** Told what a login with a saved password came to. */
	report?: (report: ServerAuthReport) => void;
	/** How long each hop of a sign-in with a saved password may take (`LOGIN_LIMIT_MS`); a seam for tests. */
	loginLimitMs?: number;
}

/** The whole environment of an ssh with a password hop; undefined: the usual one, for a connection with keys only. */
export function serverSshEnv(
	files: ServerSshFiles,
): Record<string, string> | undefined {
	return files.askpass ? { ...files.askpass.env } : undefined;
}

/**
 * How long each hop of a sign-in with a saved password may take (design D5b), from the moment it was given its password; one
 * that is never asked for it, from the start.
 */
export const LOGIN_LIMIT_MS = 30_000;
/**
 * Behind a jump host with a saved password, ssh's own limit for the server is this much of `LOGIN_LIMIT_MS` (45 s). A server
 * that was not asked for its password yet gets the same from neod, counted from the jump's login and so ending later: a server
 * that does not answer is then ssh's to tell.
 */
const BEHIND_PASSWORD_JUMP = 1.5;
/** How often the mark of a login that is under way is looked for. */
const MARK_POLL_MS = 100;

type Hop = "dest" | "jump";

/** The saved passwords an ssh of these hops signs in with, the jump first. */
const signingHops = (hops: { dest?: Asked; jump?: Asked }) =>
	(["jump", "dest"] as const).flatMap((hop) => {
		const gate = hops[hop]?.gate;
		return gate === undefined ? [] : [{ hop, gate }];
	});

/**
 * Watches the sign-in of one ssh: a hop that takes longer than the limit ends that ssh, and the jump host's mark proves its
 * password, so that whoever waits for it goes on while the server behind it still signs in. What came of a password that was
 * handed over is judged where the ssh ends. The server's own mark proves nothing to who waits: an expired password gets one too,
 * and only the answer to the command says so.
 */
function watchSignIn(
	dir: string,
	hops: { dest?: Asked; jump?: Asked },
	asked: () => ChannelOutcome,
	{ gates = loginGates, loginLimitMs = LOGIN_LIMIT_MS }: ServerSshOptions,
) {
	let signing = signingHops(hops);
	let overdue = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	let done = () => {};
	const signedIn =
		signing.length === 0
			? undefined
			: new Promise<void>((resolve) => {
					done = resolve;
				});
	return {
		signedIn,
		overdue: () => overdue,
		stop: () => clearInterval(timer),
		/** The ssh runs: `kill` ends it. */
		start(kill: () => void): void {
			if (signing.length === 0) return;
			const since: Partial<Record<Hop, number>> = { jump: Date.now() };
			// a server behind a jump host with a saved password can be asked only after that one's login
			const behind = signing.some(({ hop }) => hop === "jump");
			if (!behind) since.dest = since.jump;
			const handed = new Set<Hop>();
			timer = setInterval(() => {
				const now = Date.now();
				const outcome = asked();
				signing = signing.filter(({ hop, gate }) => {
					if (existsSync(markOf(dir, hop))) {
						if (hop === "jump") {
							gates.proven(gate);
							since.dest ??= now;
						}
						return false;
					}
					// its clock starts again when it is given the password
					if (outcome[hop] === "answered" && !handed.has(hop)) {
						handed.add(hop);
						since[hop] = now;
					}
					const unasked = hop === "dest" && behind && !handed.has(hop);
					const limit = loginLimitMs * (unasked ? BEHIND_PASSWORD_JUMP : 1);
					if (now - (since[hop] ?? now) >= limit) overdue = true;
					return true;
				});
				if (signing.length > 0 && !overdue) return;
				clearInterval(timer);
				if (overdue) kill();
				else done();
			}, MARK_POLL_MS);
			timer.unref();
		},
	};
}

/**
 * The private folder of one connection, with the askpass channel when a hop has a password. Who may sign in when is decided
 * before (`LoginGates.pass`); no folder is made for a password that is refused by now.
 */
async function makeConnectionFolder(
	baseDir: string | undefined,
	build: (dir: string) => { name: string; content: string }[],
	hops: { dest?: Asked; jump?: Asked },
	options: ServerSshOptions,
): Promise<ServerSshFiles> {
	for (const { hop, gate } of signingHops(hops)) {
		const refusal = (options.gates ?? loginGates).refused(gate);
		if (refusal) throw new ServerSignInError(hop, refusal);
	}
	const folder = await makePrivateFolder(baseDir, build);
	const configFile = join(folder.dir, "config");
	const read = () => ({
		jumpSaid: readJumpLog(folder.dir),
		dest: existsSync(markOf(folder.dir, "dest")),
		jump: existsSync(markOf(folder.dir, "jump")),
	});
	let kept: ReturnType<typeof read> | undefined;
	const jumpSaid = () => (kept ?? read()).jumpSaid;
	const loggedIn = (hop: "dest" | "jump") => (kept ?? read())[hop];
	// read before the folder goes
	const remove = () => {
		kept ??= read();
		return folder.dispose();
	};
	if (!hops.dest && !hops.jump)
		return { configFile, jumpSaid, loggedIn, dispose: remove };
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
	const watch = watchSignIn(folder.dir, hops, channel.outcome, options);
	return {
		configFile,
		jumpSaid,
		loggedIn,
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
				watch.start(kill);
			},
			signedIn: watch.signedIn,
			overdue: watch.overdue,
			outcome: channel.outcome,
			scrub: channel.scrub,
		},
		dispose() {
			watch.stop();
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
				gate: hop.signIn.gate,
			}
		: undefined;

export const knownHostsLine = (place: ServerPlace, hostKey: string): string =>
	`${hostPattern(place.address, place.port)} ${hostKey}\n`;

export const runtimeBase = (baseDir?: string): string =>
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

/**
 * The argv of the master of a server's shared connection (`shared-ssh.ts`): the same generated config, and on the command line,
 * which ssh reads first, that it listens on `socket` for followers and ends with its own command (`ControlPersist no`). A line
 * that is gone is noticed after 30 to 40 seconds. The two socket options are for the forwards it is later asked for.
 */
export function serverMasterArgs(
	files: Pick<ServerSshFiles, "configFile">,
	socket: string,
	remote: string,
): string[] {
	return [
		"-F",
		files.configFile,
		"-M",
		"-S",
		socket,
		"-o",
		"ControlPersist=no",
		"-o",
		"ServerAliveInterval=10",
		"-o",
		"ServerAliveCountMax=3",
		"-o",
		"StreamLocalBindUnlink=yes",
		"-o",
		"StreamLocalBindMask=0117",
		"-T",
		"--",
		DEST,
		remote,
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

/** The answer to a password that is being typed, when it did not get its owner in. It counts against the limit of tries. */
export class TypedPasswordError extends NeoError {}

/** The same for a server that said nothing more: neod's limit or ssh's own ended the call. */
export const silentAfterTyped = (name: string): TypedPasswordError =>
	new TypedPasswordError(
		"UNAVAILABLE",
		`${name} did not answer after the password. neod cannot tell whether it was right.`,
	);

export const closedAfterTyped = (name: string): TypedPasswordError =>
	new TypedPasswordError(
		"UNAVAILABLE",
		`The connection to ${name} ended after the password was sent, and neod saw no sign that the login worked. The password may be wrong, or the connection broke.`,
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
			return new SshSaidError(jump, "jump", clean(jumpSaid));
	}
	return new SshSaidError(own, "dest", clean(stderr));
}

/** A failure as ssh told it: its message is ssh's own line, which the owner is never shown. */
class SshSaidError extends RemoteError {
	constructor(
		{ kind, message }: RemoteError,
		hop: "jump" | "dest",
		/** All that ssh printed. */
		readonly said: string,
	) {
		super(kind, message, hop);
	}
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
	"no matching key exchange method",
	"no matching host key type",
	"no matching cipher",
	"no matching MAC",
];

function ownWords({ kind, message }: RemoteError): string {
	if (kind === "host-key-changed") return "its host key changed";
	if (kind === "auth") {
		const methods = loginMethodsOf(message).join(",");
		return methods ? `Permission denied (${methods})` : "Permission denied";
	}
	if (kind !== "unreachable" && kind !== "failed") return NOT_SHOWN;
	// kept in neod's words: without it, a reset of a connection in use reads as a drop at the first line
	if (sshResetInUse(message)) return "client_loop: Connection reset";
	const said = message.toLowerCase();
	return (
		SSH_PHRASES.find((phrase) => said.includes(phrase.toLowerCase())) ??
		(kind === "failed" ? NOT_SHOWN : "the server cannot be reached")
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
	return new NeoError(
		"UNAVAILABLE",
		passwordRefusalText(refusal.reason, who, account),
	);
}

/** A `failed` of neod's own: its time limit ended ssh before the server had answered. */
export const NO_ANSWER = "the server did not answer in time";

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
		return new NeoError("CONFLICT", hostKeyChangedText(hopName));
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
	// ssh's line never reaches the owner: what kind of trouble it was, in neod's words
	const said = error instanceof SshSaidError ? error.said : undefined;
	const trouble =
		error.kind === "unreachable" || error.kind === "failed"
			? sshTrouble(said ?? error.message)
			: undefined;
	// Without words for it the cause would be nowhere: ssh's first line, for the journal alone. Only where `said` was kept,
	// which is never for what a server with a saved password said (`withoutServerWords`; a jump host in front of it that signs
	// in with a key keeps its line); printable and cut (`classifySshFailure`).
	if (said !== undefined && !trouble)
		console.warn(`ssh to ${hopName} failed (${error.kind}): ${error.message}`);
	if (error.kind === "unreachable" || trouble) {
		// ssh tells no reason here, so none is given
		if (error.hop === "from-jump")
			return new NeoError(
				"UNAVAILABLE",
				`${jumpName ?? "The jump host"} was reached, but ${name} cannot be reached from it: ${jumpName ?? "the jump host"} could not open the connection.`,
			);
		// without words for it: neod's own message (never ssh's)
		const why = trouble
			? `${trouble.reason}. ${trouble.advice}`
			: `${said === undefined ? error.message.toLowerCase() : "no reason neod knows"}.`;
		return new NeoError(
			"UNAVAILABLE",
			error.hop === "jump"
				? `The jump host ${jumpName ?? "(jump)"} cannot be reached: ${why}`
				: `${name} (${address}:${port}) cannot be reached: ${why}`,
		);
	}
	if (error.message === NO_ANSWER)
		return new NeoError("UNAVAILABLE", `${hopName} did not answer in time`);
	return new NeoError(
		"UNAVAILABLE",
		said === undefined
			? `ssh to ${hopName} failed: ${error.message}`
			: `ssh to ${hopName} failed for a reason neod has no words for`,
	);
}

/**
 * The hop whose password ssh was given and whose login left no mark: the destination's, handed over last, before the jump's.
 */
function unmarked(
	hops: { dest: FailedHop; jump?: FailedHop },
	files: ServerSshFiles,
): "dest" | "jump" | undefined {
	const outcome = files.askpass?.outcome();
	return (["dest", "jump"] as const).find(
		(hop) =>
			outcome?.[hop] === "answered" &&
			hops[hop]?.signIn?.kind === "password" &&
			!files.loggedIn(hop),
	);
}

/** Whether ssh has a saved password and no mark that the login was taken: ending it now counts the password as refused. */
export const awaitsLogin = (
	hops: { dest: FailedHop; jump?: FailedHop },
	files: ServerSshFiles,
): boolean => unmarked(hops, files) !== undefined;

/**
 * The one rule of a password hop (design D5b), for an ssh that has ended: with its mark the password was accepted, and nothing
 * that came later is about it; without the mark a password that was handed over counts as refused, however and by whom the
 * connection was ended. What the askpass channel refused comes first. `stopped`: neod or the owner ended ssh before anything
 * came back from the far side.
 */
function byTheMark(
	failure: RemoteError,
	stderr: string,
	hops: { dest: FailedHop; jump?: FailedHop },
	files: ServerSshFiles,
	stopped: boolean,
): RemoteError {
	let judged = failure;
	if (failure instanceof ServerSignInError) {
		const hop = failure.hop === "jump" ? "jump" : "dest";
		const { refusal } = failure;
		if (
			refusal === "changed" ||
			refusal.reason === "change" ||
			!files.loggedIn(hop)
		)
			return failure;
		// ssh had its login: words that read like a refusal are the session's
		judged = new RemoteError("failed", "the connection ended", hop);
	}
	const hop = unmarked(hops, files);
	if (!hop) return judged;
	const said = hop === "jump" ? files.jumpSaid() : stderr;
	// ssh's own limit ends a connection that waits behind a jump host, before neod's does
	const timedOut = /timed out/i.test(`${stderr}\n${files.jumpSaid()}`);
	return new ServerSignInError(hop, {
		reason: TOO_MANY.test(said)
			? "password"
			: stopped || timedOut || files.askpass?.overdue()
				? "silent"
				: "closed",
	});
}

/** How one ssh ended (`code` null: it was ended); `stopped` as `byTheMark` reads it. */
interface SshEnd {
	code: number | null;
	stderr: string;
	stopped?: boolean;
}

/**
 * The failure of one ssh of a folder that has ended, with nothing secret in it; undefined when ssh itself got through. What the
 * askpass channel refused, and a password that was handed over to a login ssh never marked, count whatever the status says.
 */
export function sshFailureOf(
	hops: { dest: FailedHop; jump?: FailedHop },
	files: ServerSshFiles,
	ended: SshEnd,
): RemoteError | undefined {
	const outcome = files.askpass?.outcome();
	const refused =
		outcome &&
		[outcome.dest, outcome.jump].some(
			(seen) => typeof seen === "object" || seen === "sign-in-changed",
		);
	if (!refused && !unmarked(hops, files) && ended.code !== 255)
		return undefined;
	return failureIn(ended.stderr, hops, files, ended.stopped);
}

/**
 * The failure of this folder's ssh, which has ended, from what it printed, what its askpass channel saw and the marks it left
 * (`byTheMark`). With a saved password on the connection it says nothing the server wrote (`withoutServerWords`).
 */
export function failureIn(
	stderr: string,
	hops: { dest: FailedHop; jump?: FailedHop },
	files: ServerSshFiles,
	stopped = false,
): RemoteError {
	const failure = byTheMark(
		classifyServerFailure(
			stderr,
			hops,
			files.askpass?.outcome(),
			files.jumpSaid(),
		),
		stderr,
		hops,
		files,
		stopped,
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
// `user@host: ` with one place to split it (the first `@` after the first character): the server chooses much of these lines
const DENIED = /^\S[^\s@]*@\S+: Permission denied \(/;

/**
 * What an ssh that was run as the login check says about the gates. A gate opens only for a hop whose ssh left its mark,
 * whatever the call then came to; a refusal (`byTheMark`) or an expired password marks its hop. `ran`: neod's command said it
 * ran.
 */
function loginOutcome(
	hops: { dest: FailedHop; jump?: FailedHop },
	files: ServerSshFiles,
	ended: { code: number; stdout: string; stderr: string; ran: boolean },
): LoginOutcome {
	const asked = passwordHops(hops);
	// neod's own command says nothing that looks like this: ssh's denial counts wherever it stands
	const denial =
		ended.code === 255
			? ended.stderr
					.split("\n")
					.map((line) => line.trim())
					.find((line) => DENIED.test(line))
			: undefined;
	const failure = sshFailureOf(hops, files, {
		code: ended.code,
		stderr: denial ?? ended.stderr,
		stopped: ended.code === -1 && ended.stdout === "",
	});
	const open = asked
		.filter(({ hop }) => files.loggedIn(hop))
		.map(({ gate }) => gate);
	const refused = (hop: "dest" | "jump", refusal: LoginRefusal) => ({
		open,
		refused: {
			gate: asked.find((a) => a.hop === hop)?.gate ?? "",
			refusal,
		},
	});
	if (failure instanceof ServerSignInError) {
		if (failure.refusal !== "changed")
			return refused(failure.hop === "jump" ? "jump" : "dest", failure.refusal);
		return { open, failed: failure };
	}
	if (
		!ended.ran &&
		EXPIRED_PASSWORD.test(ended.stderr) &&
		asked.some((a) => a.hop === "dest")
	)
		return refused("dest", { reason: "change" });
	return {
		open,
		failed:
			failure ??
			new RemoteError(
				"failed",
				ended.code === -1 ? NO_ANSWER : "the login could not be checked",
				"dest",
			),
		// not asked for a password, or `failure` would be its refusal: whoever waits may try
		...(files.askpass?.overdue() ? { unanswered: true as const } : {}),
	};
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
		const run = async () => {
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
		};
		await gates.pass(gateNames(hops), run, options);
	} catch (error) {
		if (error instanceof LoginRefused)
			throw new ServerSignInError(hopOfGate(hops, error.gate), error.refusal);
		if (error instanceof LoginWaitEnded) {
			if (error.why === "stopping")
				throw new NeoError("UNAVAILABLE", "neod is stopping");
			throw new ServerSignInError(hopOfGate(hops, error.gate), "changed");
		}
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
	ended: SshEnd,
): ServerSignInError | undefined {
	const names = gateNames(hops);
	if (names.length === 0) return;
	const gates = options.gates ?? loginGates;
	const failure = sshFailureOf(hops, files, ended);
	if (failure instanceof ServerSignInError) {
		const hop = failure.hop === "jump" ? "jump" : "dest";
		const gate = passwordHops(hops).find((a) => a.hop === hop)?.gate;
		if (failure.refusal !== "changed") {
			if (gate && gates.refuse(gate, failure.refusal))
				tell(options.report, refusalReport(hop, failure.refusal));
			return failure;
		}
		// not handed out because another ssh's refusal came first: that is what this one is told
		const known = gate === undefined ? undefined : gates.refused(gate);
		if (known) return new ServerSignInError(hop, known);
	}
	if (ended.code === 255 || EXPIRED_PASSWORD.test(ended.stderr))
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
	/** neod's time limit ended it (`runSsh`). */
	stopped?: true;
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
	const run = askpass
		? deps.exec("ssh", args, {
				...options,
				env: askpass.env,
				started: askpass.started,
				after: askpass.signedIn,
			})
		: options.maxBytes === undefined
			? deps.exec("ssh", args)
			: deps.exec("ssh", args, { maxBytes: options.maxBytes });
	// An ssh neod stopped tells nothing by its status, also when it exited 255 by itself: that is neod's doing.
	return run.then((result) =>
		result.stopped ? { ...result, code: -1 } : result,
	);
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
