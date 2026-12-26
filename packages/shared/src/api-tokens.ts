import { z } from "zod";

// API tokens (docs/superpowers/specs/2026-11-25-mcp-access-design.md): what the Settings page and the `/mcp` endpoint agree on.

/** The risk ceiling of a token: it may run tools up to this class (`read < safe < control < always`). The shell is a separate switch. */
export const TokenCeiling = z.enum(["read", "safe", "control", "always"]);
export type TokenCeiling = z.infer<typeof TokenCeiling>;

/** How long a token lives, chosen when it is made. */
export const TokenLifetime = z.enum(["30d", "90d", "1y", "none"]);
export type TokenLifetime = z.infer<typeof TokenLifetime>;

/**
 * What a token is for: `mcp` is the token of Claude Code (the `/mcp` endpoint), `drop-upload` the upload-only token of the iPhone
 * Shortcut of neo Drop (one plain upload endpoint, nothing else), `memory-device` the token of one computer for Memory's device
 * routes. None of them works for another's endpoint.
 */
export const ApiTokenKind = z.enum(["mcp", "drop-upload", "memory-device"]);
export type ApiTokenKind = z.infer<typeof ApiTokenKind>;

export const CreateTokenInput = z.strictObject({
	name: z.string().trim().min(1).max(60),
	ceiling: TokenCeiling.default("control"),
	allowShell: z.boolean().default(false),
	lifetime: TokenLifetime.default("90d"),
	/**
	 * A `drop-upload` token is stored with the `read` ceiling and no shell, whatever is asked. A `memory-device` token is not made
	 * here: Memory makes it when a computer connects.
	 */
	kind: ApiTokenKind.exclude(["memory-device"]).default("mcp"),
});
export type CreateTokenInput = z.infer<typeof CreateTokenInput>;

export const ApiTokenState = z.enum(["active", "expired", "revoked"]);
export type ApiTokenState = z.infer<typeof ApiTokenState>;

/** A token as the page shows it. Never the token itself or its hash. */
export const ApiTokenView = z.object({
	id: z.string(),
	name: z.string(),
	kind: ApiTokenKind,
	/** The first 8 characters after `neo_`. */
	prefix: z.string(),
	ceiling: TokenCeiling,
	allowShell: z.boolean(),
	expiresAt: z.number().nullable(),
	createdAt: z.number(),
	lastUsedAt: z.number().nullable(),
	lastSource: z.string().nullable(),
	revokedAt: z.number().nullable(),
	state: ApiTokenState,
});
export type ApiTokenView = z.infer<typeof ApiTokenView>;

export const TokenCallOutcome = z.enum(["ran", "refused", "failed"]);
export type TokenCallOutcome = z.infer<typeof TokenCallOutcome>;

/** One row of a token's call log. */
export const ApiTokenCallView = z.object({
	id: z.number(),
	at: z.number(),
	tool: z.string(),
	summary: z.string(),
	outcome: TokenCallOutcome,
	reason: z.string().nullable(),
	source: z.string().nullable(),
});
export type ApiTokenCallView = z.infer<typeof ApiTokenCallView>;

/** What the page asks for a token's call log: newest first, `before` is the `id` of the last row it has. */
export const ApiTokenCallsInput = z.strictObject({
	id: z.string().min(1),
	limit: z.number().int().min(1).max(200).default(50),
	before: z.number().int().optional(),
});
export type ApiTokenCallsInput = z.infer<typeof ApiTokenCallsInput>;

/** The most rows of a token's call log that are kept. */
export const TOKEN_CALL_LOG_MAX = 1000;
