import { NeoError } from "@neo/shared";
import { eq, sql } from "drizzle-orm";
import {
	type CryptoKey,
	calculateJwkThumbprint,
	exportJWK,
	generateKeyPair,
	importJWK,
	type JWK,
} from "jose";
import type { Db } from "../db/open.js";
import { appPassKey } from "../db/schema.js";
import type { SecretStore } from "../secrets/store.js";

// The keys that sign the pass (`pass.ts`), used for nothing else. The public half of each is a row of `app_pass_key`, the
// private half is sealed in the secret store. Which key signs is read from the table at every call, because the command line
// changes keys in the same database; only an opened key is kept in memory, by its id.

/** Where the sign-in host lists the public keys. */
export const KEYS_PATH = "/.well-known/jwks.json";
export const PASS_KEY_PREFIX = "app-login/pass-key/";
/** A new key is listed this long before it signs, so that apps have fetched it by then. */
export const PASS_KEY_OVERLAP_MS = 60 * 60_000;
/** The old key stays listed this long after the new one took over: longer than a pass lives. */
export const PASS_KEY_TAIL_MS = 6 * 60_000;

export interface SigningKey {
	kid: string;
	key: CryptoKey;
}

export interface PassKeys {
	/** The key that signs now; makes the first one. Null: no vault key, or the stored key does not open. Never throws. */
	signing(): Promise<SigningKey | null>;
	/** What apps are told: public members only. */
	published(): { keys: JWK[] };
	/** False: a key exists and does not open, or there is no vault key. Synchronous, writes nothing. */
	usable(): boolean;
	/**
	 * A new key, listed at once; it signs after the overlap, or now with `immediately`, which drops the old ones. What
	 * `record` writes belongs to the change: when it throws, nothing is changed.
	 */
	rotate(
		immediately: boolean,
		record?: (kid: string) => void,
	): Promise<{ kid: string; signsFrom: number }>;
	/** When the next key leaves the list; null: none is on its way out. */
	retiring(): number | null;
	/** Takes away the keys that have left the list, their private halves with them. Never throws. */
	sweep(): void;
}

type Row = typeof appPassKey.$inferSelect;

const isRetired = (row: Row, now: number) =>
	row.retiredAt !== null && row.retiredAt <= now;

/**
 * The row that signs: of those not retired, the newest whose time has come. None has (the clock went back): the one made
 * first, which apps have known the longest. `rows` are in the order they were made.
 */
function signer(rows: Row[], now: number): Row | undefined {
	const good = rows.filter((r) => !isRetired(r, now));
	const due = good
		.filter((r) => r.signsFrom <= now)
		.sort((a, b) => a.signsFrom - b.signsFrom);
	return due.at(-1) ?? good[0];
}

/** Only these members are ever told, whatever the row holds. */
function publicOf(row: Row): JWK | null {
	try {
		const { kty, crv, x, y } = JSON.parse(row.publicJwk) as JWK;
		if (!kty || !crv || !x || !y) return null;
		return { kty, crv, x, y, kid: row.id, use: "sig", alg: "ES256" };
	} catch {
		return null;
	}
}

async function generate() {
	const pair = await generateKeyPair("ES256", { extractable: true });
	const shown = await exportJWK(pair.publicKey);
	return {
		kid: await calculateJwkThumbprint(shown),
		publicJwk: JSON.stringify(shown),
		privateJwk: JSON.stringify(await exportJWK(pair.privateKey)),
	};
}

export function createPassKeys(
	db: Db,
	secrets: SecretStore,
	clock: () => number,
): PassKeys {
	const opened = new Map<string, CryptoKey>();

	const rows = () => db.select().from(appPassKey).orderBy(sql`rowid`).all();

	/** Throws when what is stored does not open under this server's key. */
	const sealed = (kid: string): JWK | null => {
		const secret = secrets.get(PASS_KEY_PREFIX + kid);
		return secret ? (JSON.parse(secret.reveal()) as JWK) : null;
	};

	const insert = (
		made: Awaited<ReturnType<typeof generate>>,
		now: number,
		signsFrom: number,
	) => {
		secrets.put(PASS_KEY_PREFIX + made.kid, made.privateJwk);
		db.insert(appPassKey)
			.values({
				id: made.kid,
				publicJwk: made.publicJwk,
				createdAt: now,
				signsFrom,
			})
			.run();
	};

	const drop = (kid: string) => {
		db.delete(appPassKey).where(eq(appPassKey.id, kid)).run();
		secrets.delete(PASS_KEY_PREFIX + kid);
		opened.delete(kid);
	};

	/** A key that has left the list is of no use any more, and its private half is not to stay behind in backups. */
	const sweep = () => {
		try {
			db.$client
				.transaction(() => {
					const now = clock();
					for (const row of rows()) if (isRetired(row, now)) drop(row.id);
				})
				.immediate();
		} catch {
			// a full disk or a locked database: the next look tries again
		}
	};

	/** The first key. Whoever else made one meanwhile wins: the table is looked at again before anything is written. */
	const first = async () => {
		const made = await generate();
		db.$client
			.transaction(() => {
				const now = clock();
				if (!signer(rows(), now)) insert(made, now, now);
			})
			.immediate();
	};

	return {
		async signing() {
			if (!secrets.available) return null;
			try {
				// this runs for every file of every app: the table is read once, and again only after the first key or
				// when there is something to take away
				const all = rows();
				const now = clock();
				if (all.some((r) => isRetired(r, now))) sweep();
				let row = signer(all, now);
				if (!row) {
					await first();
					row = signer(rows(), clock());
				}
				if (!row) return null;
				let key = opened.get(row.id);
				if (!key) {
					const jwk = sealed(row.id);
					if (!jwk) return null;
					const imported = await importJWK(jwk, "ES256");
					if (imported instanceof Uint8Array) return null;
					key = imported;
					opened.set(row.id, key);
				}
				return { kid: row.id, key };
			} catch {
				// whatever is wrong with the key, the app still opens; the caller goes on without a pass
				return null;
			}
		},

		published() {
			const now = clock();
			return {
				keys: rows()
					.filter((r) => !isRetired(r, now))
					.flatMap((r) => publicOf(r) ?? []),
			};
		},

		usable() {
			if (!secrets.available) return false;
			try {
				const row = signer(rows(), clock());
				return !row || sealed(row.id) !== null;
			} catch {
				return false;
			}
		},

		retiring() {
			const now = clock();
			const leaving = rows().flatMap((r) =>
				r.retiredAt !== null && r.retiredAt > now ? [r.retiredAt] : [],
			);
			return leaving.length > 0 ? Math.min(...leaving) : null;
		},

		sweep,

		async rotate(immediately, record) {
			if (!secrets.available)
				throw new NeoError("UNAVAILABLE", "the secret key is not loaded");
			const made = await generate();
			return db.$client
				.transaction(() => {
					const now = clock();
					const all = rows();
					const current = signer(all, now);
					// gone: everything with `immediately`; else what ran out, and a key that was to sign and never did
					const gone = all.filter(
						(r) =>
							immediately ||
							isRetired(r, now) ||
							(r.id !== current?.id && r.signsFrom > now),
					);
					for (const row of gone) drop(row.id);
					const signsFrom =
						immediately || !current ? now : now + PASS_KEY_OVERLAP_MS;
					for (const row of all) {
						if (gone.includes(row)) continue;
						if (row.id !== current?.id && row.retiredAt !== null) continue;
						db.update(appPassKey)
							.set({ retiredAt: signsFrom + PASS_KEY_TAIL_MS })
							.where(eq(appPassKey.id, row.id))
							.run();
					}
					insert(made, now, signsFrom);
					record?.(made.kid);
					return { kid: made.kid, signsFrom };
				})
				.immediate();
		},
	};
}
