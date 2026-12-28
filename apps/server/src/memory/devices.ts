import { createHash, randomInt, randomUUID } from "node:crypto";
import { type MemoryPlatform, NeoError } from "@neo/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { TokenService } from "../api-tokens/service.js";
import type { Db } from "../db/open.js";
import {
	memoryDevice,
	memoryLift,
	memoryList,
	memorySame,
} from "../db/schema.js";
import type { Decision } from "./decisions.js";
import {
	connectionsOf,
	installationHash,
	installed,
	settleHolds,
} from "./installation.js";

// The computers with access, and the one-time code of "Add a computer". A computer's token is an `api_token` of kind
// `memory-device`; only its hash is stored. Removing access sets `revoked_at` and keeps the row, which its sessions name.

export const CODE_MS = 10 * 60_000;
/** Codes open at once; a further one takes the place of the oldest. */
const MAX_CODES = 10;
// no 0, 1, I, L or O, so a code that is read out can be told apart
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
/** 26 of 31 characters: more than 128 bits. */
const CODE_LENGTH = 26;

const digest = (code: string) =>
	createHash("sha256")
		.update(code.toUpperCase().replace(/[^A-Z0-9]/g, ""))
		.digest("hex");

export type DeviceRow = typeof memoryDevice.$inferSelect;

export interface Devices {
	invite(): { code: string; expiresAt: number };
	/** Whether the code is open, without using it up. */
	open(code: string): boolean;
	/** Whether the code is open; it is used up by this. */
	redeem(code: string): boolean;
	connect(computer: {
		name: string;
		platform: MemoryPlatform;
		installation?: string;
	}): {
		device: string;
		token: string;
	};
	/** A computer said the id of its installation; see `installation.ts`. */
	installed(deviceId: string, installation: string): void;
	/** The owner: `deviceId` is the same computer as `as`. */
	same(deviceId: string, as: string): void;
	/** Takes that back; a link by the installation's own id stays. */
	notSame(deviceId: string, as: string): void;
	/**
	 * A second token for a computer with access, for a managed machine that is installed again: `use` makes it the
	 * computer's one and ends the old one, `drop` ends the new one. Null when the access was removed.
	 */
	renew(deviceId: string): { token: string; use(): void; drop(): void } | null;
	/** Takes away a computer that never got its token, as if it had not been made. */
	discard(deviceId: string): void;
	/** The computer of a token, or null when its access was removed. */
	of(tokenId: string): DeviceRow | null;
	active(deviceId: string): boolean;
	/** `waiting`: what it says still waits there; undefined: it did not say. */
	seen(deviceId: string, waiting?: number): void;
	/** False when unknown or already removed. */
	remove(deviceId: string): boolean;
	/** For a token ended elsewhere (Settings): the computer it belongs to is removed. */
	removeByToken(tokenId: string): void;
	/** Whether any computer was ever connected here. */
	known(): boolean;
	/** Removes the computers whose token was ended without them. */
	sync(): void;
	/** Removes again what the list of decisions says was removed. */
	enforce(decisions: Decision[]): void;
}

export function createDevices(deps: {
	db: Db;
	tokens: Pick<TokenService, "create" | "revoke" | "get">;
	clock: () => number;
	/** Writes a decision to the list beside the database. */
	record?: (decision: Decision) => void;
	/** Called before the first computer of this database is added: the list starts with it. */
	first?: () => void;
}): Devices {
	const { db, tokens, clock } = deps;
	/** The hashes of the open codes and when they end; a restart forgets them. */
	const codes = new Map<string, number>();
	const byId = (id: string) =>
		db.select().from(memoryDevice).where(eq(memoryDevice.id, id)).get();
	const known = () =>
		db.select({ id: memoryDevice.id }).from(memoryDevice).limit(1).get() !==
		undefined;
	const revoke = (row: DeviceRow) => {
		db.update(memoryDevice)
			.set({ revokedAt: clock() })
			.where(eq(memoryDevice.id, row.id))
			.run();
		tokens.revoke(row.tokenId);
		// what waited of it goes: its names and folders, and a confirmed import that had not started
		db.delete(memoryList).where(eq(memoryList.deviceId, row.id)).run();
	};
	const remove = (deviceId: string) => {
		const row = byId(deviceId);
		if (!row || row.revokedAt !== null) return false;
		deps.record?.({ kind: "removed", device: row.id, at: clock() });
		revoke(row);
		return true;
	};
	/** Notes the installation a connection is of; where that makes it one computer with another, holds are looked at. */
	const joined = (deviceId: string, installation: string) => {
		if (!installed(db, deviceId, installationHash(installation))) return;
		const together = [...connectionsOf(db, deviceId)];
		if (together.length > 1)
			deps.record?.({ kind: "linked", devices: together, at: clock() });
		settleHolds(db, clock());
	};
	// token names are unique among live tokens, so never the computer's own name
	const issue = (name: string) =>
		tokens.create({
			kind: "memory-device",
			name,
			ceiling: "read",
			allowShell: false,
			lifetime: "none",
		});
	const link = (deviceId: string, as: string) =>
		void db
			.insert(memorySame)
			.values({ deviceId, asId: as })
			.onConflictDoNothing()
			.run();
	const unlink = (deviceId: string, as: string) =>
		db.transaction(() => {
			for (const [one, other] of [
				[deviceId, as],
				[as, deviceId],
			] as const)
				db.delete(memorySame)
					.where(and(eq(memorySame.deviceId, one), eq(memorySame.asId, other)))
					.run();
			// what was counted through the link ends with it, also if the link is made again
			for (const lift of db.select().from(memoryLift).all())
				if (!connectionsOf(db, lift.deviceId).has(lift.byDevice))
					db.delete(memoryLift)
						.where(
							and(
								eq(memoryLift.deviceId, lift.deviceId),
								eq(memoryLift.localId, lift.localId),
								eq(memoryLift.byDevice, lift.byDevice),
							),
						)
						.run();
		});
	const byToken = (tokenId: string) =>
		db
			.select()
			.from(memoryDevice)
			.where(eq(memoryDevice.tokenId, tokenId))
			.get();

	return {
		invite() {
			const now = clock();
			for (const [code, until] of codes) if (until < now) codes.delete(code);
			while (codes.size >= MAX_CODES)
				codes.delete(codes.keys().next().value as string);
			const code = Array.from(
				{ length: CODE_LENGTH },
				() => ALPHABET[randomInt(ALPHABET.length)],
			).join("");
			const expiresAt = now + CODE_MS;
			codes.set(digest(code), expiresAt);
			return { code, expiresAt };
		},
		open(input) {
			const until = codes.get(digest(input));
			return until !== undefined && clock() <= until;
		},
		redeem(input) {
			const key = digest(input);
			const until = codes.get(key);
			codes.delete(key);
			return until !== undefined && clock() <= until;
		},
		connect({ name, platform, installation }) {
			const device = randomUUID();
			if (!known()) deps.first?.();
			return db.transaction(() => {
				const made = issue(`memory:${device}`);
				db.insert(memoryDevice)
					.values({
						id: device,
						name,
						platform,
						tokenId: made.id,
						createdAt: clock(),
					})
					.run();
				if (installation) joined(device, installation);
				return { device, token: made.token };
			});
		},
		installed: joined,
		same(deviceId, as) {
			if (!byId(deviceId) || !byId(as))
				throw new NeoError("NOT_FOUND", "No such computer");
			if (deviceId === as)
				throw new NeoError("INVALID", "Choose another computer");
			deps.record?.({ kind: "same", device: deviceId, as, at: clock() });
			db.transaction(() => {
				link(deviceId, as);
				settleHolds(db, clock());
			});
		},
		notSame(deviceId, as) {
			deps.record?.({ kind: "notSame", device: deviceId, as, at: clock() });
			db.transaction(() => {
				unlink(deviceId, as);
				settleHolds(db, clock());
			});
		},
		renew(deviceId) {
			const row = byId(deviceId);
			if (!row || row.revokedAt !== null) return null;
			const made = issue(`memory:${deviceId}:${randomUUID().slice(0, 8)}`);
			return {
				token: made.token,
				use() {
					db.update(memoryDevice)
						.set({ tokenId: made.id })
						.where(eq(memoryDevice.id, deviceId))
						.run();
					tokens.revoke(row.tokenId);
				},
				drop: () => void tokens.revoke(made.id),
			};
		},
		discard(deviceId) {
			const row = byId(deviceId);
			if (!row) return;
			tokens.revoke(row.tokenId);
			db.delete(memoryDevice).where(eq(memoryDevice.id, deviceId)).run();
		},
		of: (tokenId) =>
			db
				.select()
				.from(memoryDevice)
				.where(
					and(
						eq(memoryDevice.tokenId, tokenId),
						isNull(memoryDevice.revokedAt),
					),
				)
				.get() ?? null,
		active: (deviceId) => byId(deviceId)?.revokedAt === null,
		seen(deviceId, waiting) {
			db.update(memoryDevice)
				.set({
					lastSeenAt: clock(),
					...(waiting === undefined ? {} : { waiting }),
				})
				.where(eq(memoryDevice.id, deviceId))
				.run();
		},
		remove,
		removeByToken(tokenId) {
			const row = byToken(tokenId);
			if (row) remove(row.id);
		},
		known,
		sync() {
			// ended, not merely unknown: a token that is missing lets nobody in anyway
			for (const row of db
				.select()
				.from(memoryDevice)
				.where(isNull(memoryDevice.revokedAt))
				.all())
				if (tokens.get(row.tokenId)?.revokedAt != null) remove(row.id);
		},
		enforce(decisions) {
			/** The last word on each pair of connections. */
			const links = new Map<
				string,
				Extract<Decision, { kind: "same" | "notSame" }>
			>();
			for (const decision of decisions) {
				if (decision.kind === "same" || decision.kind === "notSame")
					links.set([decision.device, decision.as].sort().join(" "), decision);
				if (decision.kind !== "removed") continue;
				const row = byId(decision.device);
				if (row && row.revokedAt === null) revoke(row);
			}
			// a link only holds back, so one made after the backup is made again
			for (const { kind, device, as } of links.values())
				if (kind === "notSame") unlink(device, as);
				else if (byId(device) && byId(as)) link(device, as);
		},
	};
}
