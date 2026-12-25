import { z } from "zod";
import { HostKeyFingerprint } from "./backup-servers.js";
import { BoxColor } from "./colors.js";
import { ResourceName } from "./ids.js";
import { EpochMs, noControl } from "./terminal.js";

// Saved ssh servers (design 2026-12-23). `SshServer...`, not `Server...`: the latter are the servers of Backups.

/**
 * Why a saved password did not sign in (D5b): `password` wrong, `otp` the server asked for a one-time code, `change` it asked
 * to change the password, `other` another question, `not-offered` it took no password at all, `closed` the connection
 * ended after the password was handed over and before the login (the password may be wrong, or the network broke), `silent` ssh
 * was stopped after the hand-over with nothing heard from the server. neod does not try such a
 * password again until the owner acts.
 */
export const PasswordRefusal = z.enum([
	"password",
	"otp",
	"change",
	"other",
	"not-offered",
	"closed",
	"silent",
]);
export type PasswordRefusal = z.infer<typeof PasswordRefusal>;

// The sentences both sides say (design section 6): neod when a connection fails, the screens for a server's state.

/**
 * The sentence of a saved password that neod does not try any more. `who` is the server whose password it was (a jump host
 * for its own), `account` the user on it.
 */
export function passwordRefusalText(
	reason: PasswordRefusal,
	who: string,
	account: string,
): string {
	const sentence: Record<PasswordRefusal, string> = {
		password: `${who} refused the saved password for ${account}. neod will not try it again until you enter the password (Servers › ${who} › Sign-in). Your sessions in tmux keep running on the server.`,
		otp: `${who} asks for a one-time code at every login. neod does not answer such questions and did not send your password to it.`,
		change: `${who} asks to change the password of ${account}. Change it on the server first (for example from another terminal), then enter the new one here.`,
		other: `${who} asked a question at login that neod does not answer. neod did not answer it.`,
		"not-offered": `${who} does not accept passwords for ${account}. Sign in with a key.`,
		closed: `The connection to ${who} ended after the password for ${account} was sent, and neod saw no sign that the login worked. neod will not try the saved password again until you enter it or choose "Try the saved password again" (Servers › ${who} › Sign-in): the password may be wrong, or the connection broke. Your sessions in tmux keep running on the server.`,
		silent: `${who} did not answer after the password for ${account}. neod will not try the saved password again until you enter it or choose "Try the saved password again" (Servers › ${who} › Sign-in): neod cannot tell whether it was taken. Your sessions in tmux keep running on the server.`,
	};
	return sentence[reason];
}

/** The words that say a server's host key is not the trusted one; a stored failure is recognised by them. */
export const HOST_KEY_CHANGED_WORDS =
	"answered with a different host key than the one you trusted";

export const hostKeyChangedText = (who: string): string =>
	`${who} ${HOST_KEY_CHANGED_WORDS}. neod did not connect. If the server was reinstalled or its keys were changed, compare the new fingerprint and trust it in Servers › ${who}. Otherwise someone may be between neod and the server.`;

/**
 * Whether one line of `text` (in any case) has one of `starts` and, after it, `end`; both are given in lower case. Plain string
 * work, not a pattern: the other side chooses much of what ssh prints, and a pattern with `.*` takes minutes on a long line
 * that repeats its start.
 */
export const oneLineHas = (
	text: string,
	starts: readonly string[],
	end: string,
): boolean =>
	text.split(/[\n\r\u2028\u2029]/).some((line) => {
		const lower = line.toLowerCase();
		return starts.some((start) => {
			const at = lower.indexOf(start);
			return at >= 0 && lower.includes(end, at + start.length);
		});
	});

/**
 * ssh's lines for a reset of a connection that was in use; a drop before that reads otherwise (`kex_exchange_identification`,
 * `Connection reset by <address> port 22`).
 */
export const sshResetInUse = (said: string): boolean =>
	oneLineHas(
		said,
		["read from remote host", "client_loop:"],
		"connection reset",
	);

/** What ssh says for each kind of trouble (the first that fits), and what neod says and advises instead. */
const SSH_TROUBLES = [
	// neod asks for the host key type it trusted: this is most often a server whose keys are new
	{
		said: /no matching host key/i,
		reason: "no matching host key type",
		advice:
			"Its host keys may have been changed (a reinstall, for example), or its ssh server is too old for this one.",
	},
	{
		said: /no matching (key exchange|cipher|mac)|no common key exchange/i,
		reason: "no common key exchange or cipher",
		advice:
			"Its ssh server and this one have no algorithm in common: update its ssh server.",
	},
	{
		said: /could not resolve|name or service not known|name not found/i,
		reason: "name not found",
		advice: "Check the address.",
	},
	{
		said: /connection refused/i,
		reason: "connection refused",
		advice:
			"Check that its ssh server is on and listens on its ssh port, and that no ban list (such as fail2ban) refuses this server.",
	},
	{
		said: /no route|network is unreachable|host is down/i,
		reason: "no route to it",
		advice: "Check that it is on and can be reached from this server.",
	},
	{
		said: /timed out/i,
		reason: "connection timed out",
		advice: "Check that it is on and that no firewall drops the connection.",
	},
	{
		said: { test: sshResetInUse },
		reason: "the connection was reset while in use",
		advice:
			"Try again. If it happens again, check the network and the server's ssh log.",
	},
	{
		said: /kex_exchange_identification|ssh_exchange_identification|banner exchange|connection (closed|reset)|closed the connection/i,
		reason: "it closed the connection at once",
		advice:
			"It may block this server after failed sign-ins (a ban list such as fail2ban), or take no more connections just now: wait before trying again.",
	},
];

/**
 * Why ssh did not get through, in neod's words. ssh's own line is never repeated: the other side chooses much of it.
 * `said` is what ssh printed; undefined where neod has no words for it.
 */
export function sshTrouble(
	said: string,
): { reason: string; advice: string } | undefined {
	const found = SSH_TROUBLES.find((trouble) => trouble.said.test(said));
	return found && { reason: found.reason, advice: found.advice };
}

/** The reason in the sentence of a server that was not reached; null for any other sentence. */
export function unreachableReason(text: string): string | null {
	// plain string work, not a pattern: on a text that repeats these words a pattern takes minutes
	const mark = " cannot be reached: ";
	// the reason, without the advice that may follow it
	const first = (reason: string) => reason.split(". ", 1)[0] as string;
	if (text.endsWith(".")) {
		const body = text.slice(0, -1);
		const jump = "The jump host ";
		if (body.startsWith(jump)) {
			// a name may hold the mark: the last one that still has a reason after it
			const at = body.lastIndexOf(mark, body.length - mark.length - 1);
			if (at > jump.length)
				return `the jump host ${body.slice(jump.length, at)}: ${first(body.slice(at + mark.length))}`;
		}
		const at = body.indexOf(mark);
		if (at >= 0 && at + mark.length < body.length)
			return first(body.slice(at + mark.length));
	}
	if (text.includes(" cannot be reached from it: "))
		return "not reachable from the jump host";
	return text.endsWith(" did not answer in time")
		? "did not answer in time"
		: null;
}

/** What kind of failure a server's sentence tells of. */
export function serverFailureKind(
	text: string,
): "host-key-changed" | "unreachable" | "key-refused" | "other" {
	if (text.includes(HOST_KEY_CHANGED_WORDS)) return "host-key-changed";
	if (unreachableReason(text) !== null) return "unreachable";
	return text.includes(" refused neod's key for ") ||
		text.includes(" does not accept keys for ")
		? "key-refused"
		: "other";
}

/** `srv-` and 8 hex digits: the id of a saved server, and its terminal target (a server of Backups has 12). */
export const SshServerId = z.string().regex(/^srv-[0-9a-f]{8}$/);
export type SshServerId = z.infer<typeof SshServerId>;

/** Whether a terminal target names a saved server. */
export const isServerTarget = (target: string): boolean =>
	SshServerId.safeParse(target).success;

export const SshServerName = z
	.string()
	.trim()
	.min(1, "Enter a name of 1 to 40 characters.")
	.max(40, "Enter a name of 1 to 40 characters.")
	.refine(noControl, "Enter a name of 1 to 40 characters.");

const ADDRESS_MESSAGE =
	"Enter a host name or an IP address (no spaces, no % and not starting with -).";
/** The rule the driver checks again (`isServerAddress` of the host package): a host name, IPv4, or IPv6 without a zone. */
const HOST_NAME = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
export const SshServerAddress = z
	.string()
	.refine(
		(value) =>
			HOST_NAME.test(value) ||
			(!value.includes("%") && z.ipv6().safeParse(value).success),
		ADDRESS_MESSAGE,
	);

const PORT_MESSAGE = "Enter a port from 1 to 65535.";
export const SshServerPort = z
	.number(PORT_MESSAGE)
	.int(PORT_MESSAGE)
	.min(1, PORT_MESSAGE)
	.max(65_535, PORT_MESSAGE);

export const SshServerUser = z
	.string()
	.regex(
		/^[A-Za-z0-9._][A-Za-z0-9._@-]{0,63}$/,
		"Enter the user name on the server: letters, digits, . _ - and @, not starting with -.",
	);

export const SshServerColour = BoxColor;

const SshServerGroup = z
	.string()
	.trim()
	.min(1)
	.max(40)
	.refine(noControl, "must not contain control characters");

/** ssh reads 1024 bytes of an answer and cuts at the first line break: a longer password would read as a wrong one. */
export const PASSWORD_MAX_BYTES = 1023;
export const PASSWORD_MESSAGE =
	"A password can have up to 1023 bytes and no line break.";
export const SshServerPassword = z
	.string()
	.refine(
		(value) =>
			value !== "" &&
			!/[\0\r\n]/.test(value) &&
			new TextEncoder().encode(value).length <= PASSWORD_MAX_BYTES,
		PASSWORD_MESSAGE,
	);

export const SshServerKeep = z.enum(["auto", "neod"]);
export type SshServerKeep = z.infer<typeof SshServerKeep>;

/** A key of its own (made by neod), or one of Security & keys, named as it is there. */
export const SshServerKeyChoice = z.discriminatedUnion("source", [
	z.strictObject({ source: z.literal("own") }),
	z.strictObject({ source: z.literal("vault"), id: ResourceName }),
]);
export type SshServerKeyChoice = z.infer<typeof SshServerKeyChoice>;

export const SshServerSignInInput = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("key"), key: SshServerKeyChoice }),
	z.strictObject({
		kind: z.literal("password"),
		password: SshServerPassword,
	}),
]);
export type SshServerSignInInput = z.infer<typeof SshServerSignInInput>;

export const SshServerProbeInput = z.strictObject({
	address: SshServerAddress,
	port: SshServerPort,
	user: SshServerUser,
	jumpId: SshServerId.optional(),
});
export type SshServerProbeInput = z.infer<typeof SshServerProbeInput>;

export const SshServerAddInput = z.strictObject({
	name: SshServerName,
	address: SshServerAddress,
	port: SshServerPort,
	user: SshServerUser,
	jumpId: SshServerId.optional(),
	/** The fingerprint the owner compared and accepted; `add` asks the server again and stores the key only when it matches. */
	trustedFingerprint: HostKeyFingerprint,
	signIn: SshServerSignInInput,
	colour: SshServerColour.optional(),
	group: SshServerGroup.optional(),
	keep: SshServerKeep.optional(),
});
export type SshServerAddInput = z.infer<typeof SshServerAddInput>;

/** Everything but the sign-in. A new address or port clears the host key and the saved password, a new user the password. */
export const SshServerUpdateInput = z.strictObject({
	id: SshServerId,
	name: SshServerName.optional(),
	address: SshServerAddress.optional(),
	port: SshServerPort.optional(),
	user: SshServerUser.optional(),
	jumpId: SshServerId.nullable().optional(),
	colour: SshServerColour.optional(),
	group: SshServerGroup.nullable().optional(),
	keep: SshServerKeep.optional(),
});
export type SshServerUpdateInput = z.infer<typeof SshServerUpdateInput>;

export const SshServerTrustInput = z.strictObject({
	id: SshServerId,
	fingerprint: HostKeyFingerprint,
});
export type SshServerTrustInput = z.infer<typeof SshServerTrustInput>;

/** The account's password, used once to put neod's key on the server; it is not kept. */
export const SshServerInstallKeyInput = z.strictObject({
	id: SshServerId,
	password: SshServerPassword,
});
export type SshServerInstallKeyInput = z.infer<typeof SshServerInstallKeyInput>;

/** Another key for a server whose chosen key is gone. */
export const SshServerKeyInput = z.strictObject({
	id: SshServerId,
	key: SshServerKeyChoice,
});
export type SshServerKeyInput = z.infer<typeof SshServerKeyInput>;

/** Set or change the saved password. */
export const SshServerPasswordInput = z.strictObject({
	id: SshServerId,
	password: SshServerPassword,
});
export type SshServerPasswordInput = z.infer<typeof SshServerPasswordInput>;

export const SshServerIdInput = z.strictObject({ id: SshServerId });
export type SshServerIdInput = z.infer<typeof SshServerIdInput>;

export const SshServerRemoveInput = z.strictObject({
	id: SshServerId,
	removeKeyFromServer: z.boolean(),
});
export type SshServerRemoveInput = z.infer<typeof SshServerRemoveInput>;

// ---- What the server answers. No field of any of these can hold a password or a private key. ----

export const SshServerHostKeyView = z.strictObject({
	type: z.string(),
	fingerprint: z.string(),
	trustedAt: EpochMs,
});

export const SshServerSignInView = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("key"),
		source: z.enum(["own", "vault"]),
		vaultKeyName: z.string().optional(),
		/** Null when the chosen key of Security & keys is gone. */
		fingerprint: z.string().nullable(),
		/** The line for `authorized_keys`, with its options and `neod-<id>`. */
		publicLine: z.string().nullable(),
		installedAt: EpochMs.nullable(),
	}),
	z.strictObject({
		kind: z.literal("password"),
		/** When the saved password was saved; null: none is saved. */
		savedAt: EpochMs.nullable(),
	}),
]);
export type SshServerSignInView = z.infer<typeof SshServerSignInView>;

export const SshServerView = z.strictObject({
	id: SshServerId,
	name: z.string(),
	address: z.string(),
	port: z.number().int(),
	user: z.string(),
	jumpId: SshServerId.nullable(),
	colour: SshServerColour,
	group: z.string().nullable(),
	hostKey: SshServerHostKeyView.nullable(),
	signIn: SshServerSignInView,
	/** Set while neod does not try a saved password: the server's own, or its jump host's. */
	refused: z
		.strictObject({
			at: EpochMs,
			reason: PasswordRefusal,
			by: z.enum(["dest", "jump"]),
		})
		.nullable(),
	keep: SshServerKeep,
	tmux: z.boolean().nullable(),
	last: z
		.strictObject({ at: EpochMs, ok: z.boolean(), text: z.string().optional() })
		.nullable(),
	/** The servers that name this one as their jump host. */
	usedAsJumpBy: z.array(SshServerId),
	/** Running sessions in neod's list. */
	sessions: z.number().int().nonnegative(),
});
export type SshServerView = z.infer<typeof SshServerView>;

export const SshServerProbeResult = z.strictObject({
	reachable: z.boolean(),
	hostKey: z
		.strictObject({ type: z.string(), fingerprint: z.string() })
		.nullable(),
	/** What the server offers, from its refusal (`publickey`, `password`, ...). */
	authMethods: z.array(z.string()),
	error: z.string().nullable(),
});
export type SshServerProbeResult = z.infer<typeof SshServerProbeResult>;

export const SshServerTestResult = z.strictObject({
	ok: z.boolean(),
	/** Where it stopped. */
	stage: z.enum(["reach", "host-key", "auth", "shell", "done"]),
	tmux: z.boolean().nullable(),
	sftp: z.boolean().nullable(),
	system: z.string().nullable(),
	error: z.string().nullable(),
});
export type SshServerTestResult = z.infer<typeof SshServerTestResult>;

export const SshServerPublicKey = z.strictObject({
	publicLine: z.string(),
	fingerprint: z.string(),
});
export type SshServerPublicKey = z.infer<typeof SshServerPublicKey>;

export const SshServerUpdateResult = z.strictObject({
	server: SshServerView,
	cleared: z.strictObject({ hostKey: z.boolean(), password: z.boolean() }),
	/** The sentence about what was cleared; null when nothing was. */
	message: z.string().nullable(),
});
export type SshServerUpdateResult = z.infer<typeof SshServerUpdateResult>;

export const SshServerRemoveResult = z.strictObject({
	/** neod's line was taken out of `authorized_keys` on the server. */
	keyRemoved: z.boolean(),
	/** What is known when it was asked for and not done; null otherwise. */
	message: z.string().nullable(),
});
export type SshServerRemoveResult = z.infer<typeof SshServerRemoveResult>;

/** What neod found on a saved server for its "Claude Code" switch; fixed words only, no text of the server. */
export const SshServerClaudeCheck = z.strictObject({
	claude: z.boolean(),
	jq: z.boolean(),
	perl: z.boolean(),
	tmux: z.boolean(),
	plugin: z.enum([
		"installed",
		"outdated",
		"modified",
		"disabled",
		"not-installed",
		"no-cli",
	]),
});
export type SshServerClaudeCheck = z.infer<typeof SshServerClaudeCheck>;

/** The "Claude Code" section of a saved server's details. */
export const SshServerClaude = z.strictObject({
	on: z.boolean(),
	/** Off in neod, and neod's plugin may still be on the server. */
	left: z.boolean(),
	/** Null while neod has not looked (off, or the server is not asked or does not answer). */
	check: SshServerClaudeCheck.nullable(),
	/** neod hears from the server now. */
	listening: z.boolean(),
	/** Why nothing is shown at the moment, or why off left the plugin there, in neod's words; else null. */
	note: z.string().nullable(),
});
export type SshServerClaude = z.infer<typeof SshServerClaude>;

/** "VS Code" in a saved server's details; fixed words of neod only, no text of the server. */
export const SshServerVsCode = z.strictObject({
	on: z.boolean(),
	/** Off in neod, and what neod installed there, or the forwarding on its key line, may still be there. */
	left: z.boolean(),
	/** What the owner has to know: something of neod's that stays, or a key line neod did not change; else null. */
	note: z.string().nullable(),
});
export type SshServerVsCode = z.infer<typeof SshServerVsCode>;
