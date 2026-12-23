import { randomInt, randomUUID } from "node:crypto";
import type { MemoryPlatform } from "@neo/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { TokenService } from "../api-tokens/service.js";
import type { Db } from "../db/open.js";
import { memoryDevice } from "../db/schema.js";

// The computers with access, and the one-time code of "Add a computer". A computer's token is an `api_token` of kind
// `memory-device`; only its hash is stored. Removing access sets `revoked_at` and keeps the row, which its sessions name.

export const CODE_MS = 10 * 60_000;
/** Codes open at once; a further one takes the place of the oldest. */
const MAX_CODES = 10;
// no 0, 1, I, L or O: the code is read off a screen and typed
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export type DeviceRow = typeof memoryDevice.$inferSelect;

export interface Devices {
	invite(): { code: string; expiresAt: number };
	/** Whether the code is open; it is used up by this. */
	redeem(code: string): boolean;
	connect(computer: { name: string; platform: MemoryPlatform }): {
		device: string;
		token: string;
	};
	/** The computer of a token, or null when its access was removed. */
	of(tokenId: string): DeviceRow | null;
	active(deviceId: string): boolean;
	/** `waiting`: what it says still waits there; undefined: it did not say. */
	seen(deviceId: string, waiting?: number): void;
	/** False when unknown or already removed. */
	remove(deviceId: string): boolean;
}

export function createDevices(deps: {
	db: Db;
	tokens: Pick<TokenService, "create" | "revoke">;
	clock: () => number;
}): Devices {
	const { db, tokens, clock } = deps;
	/** Open codes and when they end; a restart forgets them. */
	const codes = new Map<string, number>();
	const byId = (id: string) =>
		db.select().from(memoryDevice).where(eq(memoryDevice.id, id)).get();

	return {
		invite() {
			const now = clock();
			for (const [code, until] of codes) if (until < now) codes.delete(code);
			while (codes.size >= MAX_CODES)
				codes.delete(codes.keys().next().value as string);
			const code = Array.from(
				{ length: 8 },
				() => ALPHABET[randomInt(ALPHABET.length)],
			).join("");
			const expiresAt = now + CODE_MS;
			codes.set(code, expiresAt);
			return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt };
		},
		redeem(input) {
			const code = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
			const until = codes.get(code);
			codes.delete(code);
			return until !== undefined && clock() <= until;
		},
		connect({ name, platform }) {
			const device = randomUUID();
			return db.transaction(() => {
				// token names are unique among live tokens, so never the computer's own name
				const made = tokens.create({
					kind: "memory-device",
					name: `memory:${device}`,
					ceiling: "read",
					allowShell: false,
					lifetime: "none",
				});
				db.insert(memoryDevice)
					.values({
						id: device,
						name,
						platform,
						tokenId: made.id,
						createdAt: clock(),
					})
					.run();
				return { device, token: made.token };
			});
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
		remove(deviceId) {
			const row = byId(deviceId);
			if (!row || row.revokedAt !== null) return false;
			db.update(memoryDevice)
				.set({ revokedAt: clock() })
				.where(eq(memoryDevice.id, deviceId))
				.run();
			tokens.revoke(row.tokenId);
			return true;
		},
	};
}
