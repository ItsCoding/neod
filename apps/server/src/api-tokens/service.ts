import {
	createHash,
	randomBytes,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import {
	type ApiTokenCallView,
	type ApiTokenKind,
	type ApiTokenView,
	type CreateTokenInput,
	NeoError,
	TOKEN_CALL_LOG_MAX,
	type TokenCallOutcome,
	type TokenLifetime,
} from "@neo/shared";
import {
	and,
	desc,
	eq,
	gt,
	isNotNull,
	isNull,
	lt,
	lte,
	notInArray,
} from "drizzle-orm";
import type { Db } from "../db/open.js";
import { apiToken, apiTokenCall } from "../db/schema.js";

// API tokens (docs/superpowers/specs/2026-11-25-mcp-access-design.md, 4.1 and 4.2). A token is `neo_` and 32 random bytes in
// lowercase base32. Only its sha-256 hex is stored; the plain token is returned by `create` once and appears nowhere else:
// not in a column, a log line or an audit row.

export type ApiTokenRow = typeof apiToken.$inferSelect;

const PREFIX = "neo_";
/** 32 bytes in base32 without padding: ceil(256 / 5). */
const BODY_CHARS = 52;
const SHOWN_PREFIX_CHARS = 8;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const DAY_MS = 86_400_000;
const LIFETIME_DAYS: Record<TokenLifetime, number | null> = {
	"30d": 30,
	"90d": 90,
	"1y": 365,
	none: null,
};
const MAX_TEXT = 200;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]+/g;
const WELL_FORMED = new RegExp(`^${PREFIX}[a-z2-7]{${BODY_CHARS}}$`);

/** RFC 4648 base32, lowercase, no padding. */
function base32(bytes: Buffer): string {
	let bits = 0;
	let value = 0;
	let out = "";
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
	return out;
}

const sha256Hex = (value: string) =>
	createHash("sha256").update(value).digest("hex");

const oneLine = (text: string) =>
	text.replace(CONTROL, " ").trim().slice(0, MAX_TEXT);

export interface CallLogEntry {
	tokenId: string;
	tool: string;
	summary: string;
	outcome: TokenCallOutcome;
	reason?: string | null;
	source: string | null;
}

export interface TokenService {
	/** Makes a token. The plain token is in the result and nowhere else. */
	create(input: Omit<CreateTokenInput, "kind"> & { kind?: ApiTokenKind }): {
		id: string;
		token: string;
	};
	/** Newest first, revoked tokens included, of one kind (default: every kind). Never the hash. */
	list(kind?: ApiTokenKind): ApiTokenView[];
	get(id: string): ApiTokenRow | undefined;
	/** False when the token is unknown or already revoked. */
	revoke(id: string): boolean;
	/** The row of a good token; null for a malformed, unknown, expired or revoked one. */
	authenticate(bearer: string): ApiTokenRow | null;
	/** Whether the token exists, is not revoked and has not expired. */
	isActive(id: string): boolean;
	touch(id: string, source: string): void;
	/** Appends one row to the token's call log and trims the log to the newest 1000. */
	logCall(entry: CallLogEntry): void;
	/** The token's calls, newest first; `before` is the `id` of the last row the caller has (ids rise with the writes, so rows of one millisecond are not skipped). */
	calls(
		id: string,
		opts: { limit: number; before?: number },
	): ApiTokenCallView[];
	/** Tokens that are not revoked and expire within `withinMs` (and have not expired yet). */
	expiringSoon(withinMs: number): ApiTokenRow[];
	/** Tokens that are not revoked and have expired. */
	expired(): ApiTokenRow[];
}

export function createTokenService(db: Db, clock: () => number): TokenService {
	const stateOf = (row: ApiTokenRow, t: number): ApiTokenView["state"] =>
		row.revokedAt !== null
			? "revoked"
			: row.expiresAt !== null && row.expiresAt <= t
				? "expired"
				: "active";

	const viewOf = (row: ApiTokenRow, t: number): ApiTokenView => ({
		id: row.id,
		name: row.name,
		kind: row.kind as ApiTokenKind,
		prefix: row.prefix,
		ceiling: row.ceiling as ApiTokenView["ceiling"],
		allowShell: row.allowShell,
		expiresAt: row.expiresAt,
		createdAt: row.createdAt,
		lastUsedAt: row.lastUsedAt,
		lastSource: row.lastSource,
		revokedAt: row.revokedAt,
		state: stateOf(row, t),
	});

	const get = (id: string) =>
		db.select().from(apiToken).where(eq(apiToken.id, id)).get();

	return {
		create(given) {
			// An upload-only token and a computer's token for Memory can do one thing; whatever else is asked, they are stored as a
			// read token with no shell.
			const kind: ApiTokenKind = given.kind ?? "mcp";
			const input: Omit<CreateTokenInput, "kind"> =
				kind !== "mcp"
					? { ...given, ceiling: "read", allowShell: false }
					: given;
			// The shell is for a token that may already control things; a read or safe token never gets it (the adapter checks again).
			if (
				input.allowShell &&
				input.ceiling !== "control" &&
				input.ceiling !== "always"
			)
				throw new NeoError(
					"INVALID",
					"Allow shell needs the Control or Always ceiling.",
				);
			const t = clock();
			const clash = db
				.select({ id: apiToken.id })
				.from(apiToken)
				.where(and(eq(apiToken.name, input.name), isNull(apiToken.revokedAt)))
				.get();
			if (clash)
				throw new NeoError("CONFLICT", "A token with this name exists.");
			const token = `${PREFIX}${base32(randomBytes(32))}`;
			const days = LIFETIME_DAYS[input.lifetime];
			const id = randomUUID();
			db.insert(apiToken)
				.values({
					id,
					name: input.name,
					hash: sha256Hex(token),
					prefix: token.slice(
						PREFIX.length,
						PREFIX.length + SHOWN_PREFIX_CHARS,
					),
					ceiling: input.ceiling,
					allowShell: input.allowShell,
					kind,
					expiresAt: days === null ? null : t + days * DAY_MS,
					createdAt: t,
				})
				.run();
			return { id, token };
		},

		list(kind) {
			const t = clock();
			return db
				.select()
				.from(apiToken)
				.where(kind === undefined ? undefined : eq(apiToken.kind, kind))
				.orderBy(desc(apiToken.createdAt), desc(apiToken.id))
				.all()
				.map((row) => viewOf(row, t));
		},

		get,

		revoke(id) {
			return (
				db
					.update(apiToken)
					.set({ revokedAt: clock() })
					.where(and(eq(apiToken.id, id), isNull(apiToken.revokedAt)))
					.run().changes > 0
			);
		},

		authenticate(bearer) {
			if (typeof bearer !== "string" || !WELL_FORMED.test(bearer)) return null;
			const hash = sha256Hex(bearer);
			const row = db
				.select()
				.from(apiToken)
				.where(eq(apiToken.hash, hash))
				.get();
			if (!row) return null;
			const stored = Buffer.from(row.hash, "hex");
			const given = Buffer.from(hash, "hex");
			if (stored.length !== given.length || !timingSafeEqual(stored, given))
				return null;
			return stateOf(row, clock()) === "active" ? row : null;
		},

		isActive(id) {
			const row = get(id);
			return row !== undefined && stateOf(row, clock()) === "active";
		},

		touch(id, source) {
			db.update(apiToken)
				.set({ lastUsedAt: clock(), lastSource: source })
				.where(eq(apiToken.id, id))
				.run();
		},

		logCall(entry) {
			db.transaction((tx) => {
				tx.insert(apiTokenCall)
					.values({
						tokenId: entry.tokenId,
						at: clock(),
						tool: oneLine(entry.tool),
						summary: oneLine(entry.summary),
						outcome: entry.outcome,
						reason: entry.reason ? oneLine(entry.reason) : null,
						source: entry.source,
					})
					.run();
				const keep = tx
					.select({ id: apiTokenCall.id })
					.from(apiTokenCall)
					.where(eq(apiTokenCall.tokenId, entry.tokenId))
					.orderBy(desc(apiTokenCall.id))
					.limit(TOKEN_CALL_LOG_MAX);
				tx.delete(apiTokenCall)
					.where(
						and(
							eq(apiTokenCall.tokenId, entry.tokenId),
							notInArray(apiTokenCall.id, keep),
						),
					)
					.run();
			});
		},

		calls(id, opts) {
			return db
				.select({
					id: apiTokenCall.id,
					at: apiTokenCall.at,
					tool: apiTokenCall.tool,
					summary: apiTokenCall.summary,
					outcome: apiTokenCall.outcome,
					reason: apiTokenCall.reason,
					source: apiTokenCall.source,
				})
				.from(apiTokenCall)
				.where(
					and(
						eq(apiTokenCall.tokenId, id),
						opts.before === undefined
							? undefined
							: lt(apiTokenCall.id, opts.before),
					),
				)
				.orderBy(desc(apiTokenCall.id))
				.limit(opts.limit)
				.all()
				.map((row) => ({
					...row,
					outcome: row.outcome as TokenCallOutcome,
				}));
		},

		expiringSoon(withinMs) {
			const t = clock();
			return db
				.select()
				.from(apiToken)
				.where(
					and(
						isNull(apiToken.revokedAt),
						isNotNull(apiToken.expiresAt),
						gt(apiToken.expiresAt, t),
						lte(apiToken.expiresAt, t + withinMs),
					),
				)
				.orderBy(apiToken.expiresAt)
				.all();
		},

		expired() {
			const t = clock();
			return db
				.select()
				.from(apiToken)
				.where(
					and(
						isNull(apiToken.revokedAt),
						isNotNull(apiToken.expiresAt),
						lte(apiToken.expiresAt, t),
					),
				)
				.orderBy(apiToken.expiresAt)
				.all();
		},
	};
}
