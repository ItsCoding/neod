import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import { COMMAND_NAME, isBlockedName } from "./commands.js";

// The bridge's secrets and the owner's list, both in the `setting` table (no migration). The token of a machine is shown once, in
// the config file neo writes there; neo keeps only its sha256. One token per machine: a token that leaked from one machine opens
// no other machine's socket.

const tokenKey = (target: string) => `claude.bridge.token.${target}`;
const COMMANDS_KEY = "claude.bridge.commands";
export const MAX_OWNER_COMMANDS = 50;

export interface TokenRecord {
	hash: string;
	issuedAt: number;
	/** The token before this one, still accepted until the first poll with this one (the file on the machine may be either). */
	alsoHash?: string;
}

const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");

function isRecord(value: unknown): value is TokenRecord {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as TokenRecord).hash === "string" &&
		/^[0-9a-f]{64}$/.test((value as TokenRecord).hash) &&
		typeof (value as TokenRecord).issuedAt === "number" &&
		((value as TokenRecord).alsoHash === undefined ||
			/^[0-9a-f]{64}$/.test((value as TokenRecord).alsoHash as string))
	);
}

function put(db: Db, key: string, value: unknown, now: number): void {
	db.insert(setting)
		.values({ key, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
}

/** 32 random bytes, base64url. Only the hash is stored; the old token of the machine stops working. */
export function issueBridgeToken(db: Db, target: string, now: number): string {
	const token = randomBytes(32).toString("base64url");
	put(db, tokenKey(target), { hash: sha256(token), issuedAt: now }, now);
	return token;
}

/** What is stored for a machine, to put it back when the new file could not be written. */
export function snapshotBridgeToken(
	db: Db,
	target: string,
): TokenRecord | undefined {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, tokenKey(target)))
		.get();
	return isRecord(row?.value) ? row.value : undefined;
}

/** The new token is in the database and the file may or may not have it: the one before it keeps working until the new one is used. */
export function keepBothTokens(
	db: Db,
	target: string,
	previous: TokenRecord | undefined,
): void {
	const current = snapshotBridgeToken(db, target);
	if (!current || !previous || previous.hash === current.hash) return;
	put(
		db,
		tokenKey(target),
		{ ...current, alsoHash: previous.hash },
		current.issuedAt,
	);
}

export function restoreBridgeToken(
	db: Db,
	target: string,
	record: TokenRecord | undefined,
): void {
	if (record) put(db, tokenKey(target), record, record.issuedAt);
	else forgetBridgeToken(db, target);
}

export function verifyBridgeToken(
	db: Db,
	target: string,
	token: string,
): boolean {
	const record = snapshotBridgeToken(db, target);
	if (!record || token === "") return false;
	const given = Buffer.from(sha256(token), "hex");
	if (timingSafeEqual(given, Buffer.from(record.hash, "hex"))) {
		// the new token is in use: the one before it is over
		if (record.alsoHash !== undefined)
			put(
				db,
				tokenKey(target),
				{ hash: record.hash, issuedAt: record.issuedAt },
				record.issuedAt,
			);
		return true;
	}
	return (
		record.alsoHash !== undefined &&
		timingSafeEqual(given, Buffer.from(record.alsoHash, "hex"))
	);
}

export function forgetBridgeToken(db: Db, target: string): void {
	db.delete(setting)
		.where(eq(setting.key, tokenKey(target)))
		.run();
}

function validList(list: unknown): string[] {
	if (!Array.isArray(list)) return [];
	const names = list.filter(
		(name): name is string =>
			typeof name === "string" &&
			COMMAND_NAME.test(name) &&
			!isBlockedName(name),
	);
	return [...new Set(names)].slice(0, MAX_OWNER_COMMANDS);
}

/** The plugin commands the owner allowed (Settings); safe built-ins are not in it. */
export function readOwnerCommands(db: Db): string[] {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, COMMANDS_KEY))
		.get();
	return validList(row?.value);
}

export function writeOwnerCommands(
	db: Db,
	list: readonly string[],
	now: number,
): string[] {
	const stored = validList(list);
	put(db, COMMANDS_KEY, stored, now);
	return stored;
}
