import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NeoError, type PasswordRefusal } from "@neo/shared";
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
			/** Only for `other`: the server's question, printable, 80 characters at most. */
			question?: string;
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
	/** Setting the key up: the pinned host key, the password typed into ssh's own prompt. */
	| "password";

interface HostBlock {
	alias: string;
	place: ServerPlace;
	hostKey: string | null;
	mode: Mode;
	keyFile: string | null;
	knownHostsFile: string;
	proxyJump: string;
}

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
	if (block.mode === "probe") {
		options.set("StrictHostKeyChecking", "accept-new");
		options.set("PubkeyAuthentication", "no");
		options.delete("IdentitiesOnly");
	}
	if (block.mode === "password") {
		options.set("BatchMode", "no");
		options.set("PreferredAuthentications", "password,keyboard-interactive");
		options.set("PubkeyAuthentication", "no");
		options.set("PasswordAuthentication", "yes");
		options.set("KbdInteractiveAuthentication", "yes");
		options.set("NumberOfPasswordPrompts", "1");
		options.delete("IdentitiesOnly");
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
		`  ProxyJump ${block.proxyJump}`,
		...optionsOf(block).map(([name, value]) => `  ${name} ${value}`),
	];
}

interface Plan {
	dir: string;
	dest: {
		place: ServerPlace;
		hostKey: string | null;
		mode: Mode;
		key: boolean;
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
			mode: "key",
			keyFile: join(plan.dir, "jump.key"),
			knownHostsFile: join(plan.dir, "jump.known_hosts"),
			proxyJump: "none",
		});
	blocks.push({
		alias: DEST,
		place: checkServerPlace(plan.dest.place),
		hostKey: plan.dest.hostKey,
		mode: plan.dest.mode,
		keyFile: plan.dest.key ? join(plan.dir, "key") : null,
		knownHostsFile: join(plan.dir, "known_hosts"),
		proxyJump: jump ? JUMP : "none",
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
		dest: { place: dest, hostKey: dest.hostKey, mode: "key", key: true },
		jump: ep.jump,
	});
}

export interface ServerSshFiles {
	/** The generated `ssh_config`: pass it as `-F`. */
	configFile: string;
	/** Overwrites the files with zeros and removes the private folder. Safe to call twice. */
	dispose(): Promise<void>;
}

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

/** The hop's key and pinned host key as the two files the config of its block names. */
const hopFiles = (prefix: string, hop: ServerHop) => [
	{ name: `${prefix}key`, content: withNewline(keyOf(hop)) },
	{
		name: `${prefix}known_hosts`,
		content: knownHostsLine(hop, hop.hostKey),
	},
];

/**
 * The files of one connection: the config, the key, the known_hosts file with the one pinned host key, and the same two for the
 * jump host. All refused values are refused here, before a folder exists.
 */
export async function makeServerSshFiles(
	ep: ServerEndpoint,
	baseDir?: string,
): Promise<ServerSshFiles> {
	const dest = checkServerHop(ep);
	const jump = ep.jump ? checkServerHop(ep.jump) : undefined;
	let config = "";
	const folder = await makePrivateFolder(baseDir, (dir) => {
		config = serverSshConfig({ ...dest, ...(jump ? { jump } : {}) }, dir);
		return [
			...hopFiles("", dest),
			...(jump ? hopFiles("jump.", jump) : []),
			{ name: "config", content: config },
		];
	});
	return { configFile: join(folder.dir, "config"), dispose: folder.dispose };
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

/** The login methods of ssh's refusal (`Permission denied (publickey,password).`), or an empty list. */
export function loginMethodsOf(stderr: string): string[] {
	const list = /Permission denied \(([a-z][a-z,-]*)\)/i.exec(stderr)?.[1] ?? "";
	return list === "" ? [] : list.toLowerCase().split(",");
}

const printable = (text: string): string =>
	text.replace(/[^\x20-\x7e\n]/g, "?");

/**
 * What ssh printed when it could not run a call to a saved server, as one failure with the hop it belongs to (`classifySshFailure`
 * plus the jump host: its host key file is named in the text, its address in the connect line, and a server behind it that cannot
 * be reached is `stdio forwarding failed`).
 *
 * Both hops run at `LogLevel ERROR`, so through a jump ssh says no more than that: why the channel failed (`open failed`) and that
 * the outer connection closed are logged below that level.
 */
export function classifyServerFailure(
	stderr: string,
	hops: { dest: ServerPlace; jump?: ServerPlace },
): RemoteError {
	// ssh ends its lines with `\r\n`
	const text = printable(stderr.replaceAll("\r", ""));
	const base = classifySshFailure(text);
	const { jump } = hops;
	if (base.kind === "host-key-changed")
		return new RemoteError(
			base.kind,
			base.message,
			jump && /jump\.known_hosts/.test(text) ? "jump" : "dest",
		);
	if (!jump) return new RemoteError(base.kind, base.message, "dest");
	if (/stdio forwarding failed/i.test(text))
		return new RemoteError(
			"unreachable",
			"the jump host could not open the connection",
			"from-jump",
		);
	// ssh writes host names in lower case, whatever the config says
	const said = text.toLowerCase();
	const says = (words: string) => said.includes(words.toLowerCase());
	const jumpWords = [
		`connect to host ${jump.address} port ${jump.port}`,
		`${jump.user}@${jump.address}: `,
		`resolve hostname ${jump.address}`,
	];
	const ofJump =
		jumpWords.some(says) && !says(`${hops.dest.user}@${hops.dest.address}: `);
	return new RemoteError(base.kind, base.message, ofJump ? "jump" : "dest");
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

/** The sentence for a failure (design section 6). `error` is what `classifyServerFailure` returned. */
export function serverFailureText(
	error: RemoteError,
	words: ServerWords,
): NeoError {
	const { name, address, port, user, jumpName } = words;
	const hopName = error.hop === "jump" ? (jumpName ?? "the jump host") : name;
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
	return new NeoError("UNAVAILABLE", `ssh to ${name} failed: ${error.message}`);
}

// ---- First contact -----------------------------------------------------------------------------------------------------------

/** What `exec` of a seam returns: a program that ran to its end. */
export interface ServerExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface ServerSshDeps {
	/** Runs a program to the end without a terminal. `ssh` is the program; the arguments are the whole call. */
	exec(file: string, args: string[]): Promise<ServerExecResult>;
	/** Where the private folder is made (default: `RUNTIME_DIRECTORY`, else the temp folder). */
	baseDir?: string;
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
 * strictly), where `ssh-keyscan` from here could not reach the server.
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
	const folder = await makePrivateFolder(deps.baseDir, (dir) => [
		{ name: "known_hosts", content: "" },
		...(jump ? hopFiles("jump.", jump) : []),
		{
			name: "config",
			content: renderConfig({
				dir,
				dest: { place, hostKey: null, mode: "probe", key: false },
				jump,
			}),
		},
	]);
	try {
		const result = await deps.exec("ssh", [
			"-F",
			join(folder.dir, "config"),
			"-T",
			"--",
			DEST,
			"true",
		]);
		const recorded = (
			await readFile(join(folder.dir, "known_hosts"), "utf8").catch(() => "")
		)
			.split("\n")
			.filter((line) => line.trim() !== "");
		const failure = classifyServerFailure(result.stderr, {
			dest: place,
			jump,
		});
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
	} finally {
		await folder.dispose().catch(() => undefined);
	}
}

export { hopFiles, makePrivateFolder as makeServerFolder, renderConfig };
