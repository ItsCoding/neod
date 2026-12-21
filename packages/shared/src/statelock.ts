import { z } from "zod";
import { PANEL_LABEL } from "./gateway.js";

// The encrypted state volume (docs/superpowers/specs/2026-11-26-state-encryption-design.md): what the unlock log in Settings and
// the server agree on. No password or key ever appears in these shapes.

/** What the open service answered to one attempt. */
export const UnlockResult = z.enum([
	"opened",
	"wrong",
	"busy",
	"already-open",
	"rate-limited",
	"error",
]);
export type UnlockResult = z.infer<typeof UnlockResult>;

/** One line of the unlock log: when, from where (an address, `ssh:<address>`, `console`), and what came of it. */
export const UnlockAttemptView = z.object({
	id: z.number().int(),
	/** Epoch milliseconds. */
	at: z.number().int(),
	source: z.string().max(64),
	result: UnlockResult,
});
export type UnlockAttemptView = z.infer<typeof UnlockAttemptView>;

export const StateLockStatus = z.object({
	/** Whether this host uses the encrypted state volume (the config file exists). */
	configured: z.boolean(),
	/** The latest good unlock, or null (none logged yet). */
	lastUnlock: z
		.object({ at: z.number().int(), source: z.string().max(64) })
		.nullable(),
	/** Wrong passwords that came before the last good unlock, since the unlock before it (and since the owner last dismissed the notice). */
	failedSinceLast: z.number().int().nonnegative(),
});
export type StateLockStatus = z.infer<typeof StateLockStatus>;

export const UnlockAttemptsInput = z.strictObject({
	limit: z.number().int().min(1).max(200).default(50),
	/** The id of the last row of the previous page; the next page starts after it. */
	before: z.number().int().positive().optional(),
});
export type UnlockAttemptsInput = z.infer<typeof UnlockAttemptsInput>;

export const UNLOCK_LOG_RETENTION_DAYS = 365;

/**
 * The panel's own name as the unlock certificate knows it (`neo.lab.example.com`): lower case labels, no underscore and no
 * asterisk, so it can never name the wildcard (`*.lab.example.com`, stored by Caddy as `wildcard_.lab.example.com`).
 */
export const UnlockCertName = z
	.string()
	.max(253)
	.regex(
		/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/,
	)
	// Only the panel's own name (`neo.<zone>`): the helper copies the key of the certificate it is asked for to a place that the neo
	// user can read, so a compromised neo must not be able to pull the key of any other exact-name certificate out of Caddy's storage.
	.refine((n) => n.startsWith(`${PANEL_LABEL}.`), {
		message: `must be the panel's name (${PANEL_LABEL}.<zone>)`,
	});

/** `statelock.tls.sync`: copy the certificate and key of exactly this name from Caddy's storage to /etc/neo/unlock-tls. */
export const UnlockTlsSyncArgs = z.strictObject({ name: UnlockCertName });
export const UnlockTlsSyncResult = z.object({
	/** Whether the files in /etc/neo/unlock-tls were replaced (false: they were already these). */
	changed: z.boolean(),
	/** False when Caddy has no certificate and key for that name yet. */
	found: z.boolean(),
});
export type UnlockTlsSyncResult = z.infer<typeof UnlockTlsSyncResult>;

const LockoutIpv4 = z
	.string()
	.regex(
		/^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$/,
	);

/**
 * `statelock.lockout.check` (read-only): what would lock the owner out after the next reboot, asked while the host is unlocked
 * (review m8). `login` is the ssh login user, `addresses` the addresses the house and the tailnet reach the host on (sshd's Match
 * blocks can differ for each); loopback is always asked too.
 */
export const LockoutLogin = z.string().regex(/^[a-z_][a-z0-9_.-]{0,31}$/);
export const LockoutCheckArgs = z.strictObject({
	login: LockoutLogin,
	addresses: z.array(LockoutIpv4).max(3),
});
export const LockoutCheckResult = z.object({
	/** One short sentence per problem; empty when the host can be reached while it is locked. */
	problems: z.array(z.string().min(1).max(300)).max(20),
});
export type LockoutCheckResult = z.infer<typeof LockoutCheckResult>;
