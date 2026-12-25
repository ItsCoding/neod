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
import { appPassKey, type oidcKey } from "../db/schema.js";
import type { SecretStore } from "../secrets/store.js";

// The keys that sign what neod says about who signed in: of the pass (`pass.ts`) and, apart from it, of the sign-in from
// outside (`public/keys.ts`). Each use has a list of its own: the public half of a key is a row of its table, the private half
// is sealed in the secret store under its prefix. Which key signs is read from the table at every call, because the command
// line changes keys in the same database; only an opened key is kept in memory, by its id.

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

/** One list of keys. */
export interface SigningKeyOptions {
	table: typeof appPassKey | typeof oidcKey;
	/** Where a private half is sealed: `<prefix><kid>`. */
	prefix: string;
	alg: "ES256" | "RS256";
	/** A new key is listed this long before it signs. */
	overlapMs: number;
	/** The old key stays listed this long after the new one took over. */
	tailMs: number;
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

/** What a public key of each kind is made of. */
const PUBLIC_MEMBERS = {
	ES256: ["kty", "crv", "x", "y"],
	RS256: ["kty", "n", "e"],
} as const;

/** Only these members are ever told, whatever the row holds. */
function publicOf(row: Row, alg: SigningKeyOptions["alg"]): JWK | null {
	try {
		const stored = JSON.parse(row.publicJwk) as Record<string, unknown>;
		const told: Record<string, unknown> = {};
		for (const member of PUBLIC_MEMBERS[alg]) {
			if (!stored[member]) return null;
			told[member] = stored[member];
		}
		return { ...(told as unknown as JWK), kid: row.id, use: "sig", alg };
	} catch {
		return null;
	}
}

async function generate(alg: SigningKeyOptions["alg"]) {
	const pair = await generateKeyPair(alg, {
		extractable: true,
		modulusLength: 2048,
	});
	const shown = await exportJWK(pair.publicKey);
	return {
		kid: await calculateJwkThumbprint(shown),
		publicJwk: JSON.stringify(shown),
		privateJwk: JSON.stringify(await exportJWK(pair.privateKey)),
	};
}

export const createPassKeys = (
	db: Db,
	secrets: SecretStore,
	clock: () => number,
): PassKeys =>
	createSigningKeys(db, secrets, clock, {
		table: appPassKey,
		prefix: PASS_KEY_PREFIX,
		alg: "ES256",
		overlapMs: PASS_KEY_OVERLAP_MS,
		tailMs: PASS_KEY_TAIL_MS,
	});

export function createSigningKeys(
	db: Db,
	secrets: SecretStore,
	clock: () => number,
	options: SigningKeyOptions,
): PassKeys & {
	/** The private keys, the one that signs first, then every other one listed. Null: there is none that signs. */
	privateJwks(): Promise<JWK[] | null>;
} {
	const { prefix, alg, overlapMs, tailMs } = options;
	// the tables of the lists have the same columns
	const table = options.table as typeof appPassKey;
	const opened = new Map<string, CryptoKey>();

	const rows = () => db.select().from(table).orderBy(sql`rowid`).all();

	/** Throws when what is stored does not open under this server's key. */
	const sealed = (kid: string): JWK | null => {
		const secret = secrets.get(prefix + kid);
		return secret ? (JSON.parse(secret.reveal()) as JWK) : null;
	};

	const insert = (
		made: Awaited<ReturnType<typeof generate>>,
		now: number,
		signsFrom: number,
	) => {
		secrets.put(prefix + made.kid, made.privateJwk);
		db.insert(table)
			.values({
				id: made.kid,
				publicJwk: made.publicJwk,
				createdAt: now,
				signsFrom,
			})
			.run();
	};

	const drop = (kid: string) => {
		db.delete(table).where(eq(table.id, kid)).run();
		secrets.delete(prefix + kid);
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
		const made = await generate(alg);
		db.$client
			.transaction(() => {
				const now = clock();
				if (!signer(rows(), now)) insert(made, now, now);
			})
			.immediate();
	};

	const keys: PassKeys = {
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
					const imported = await importJWK(jwk, alg);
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
					.flatMap((r) => publicOf(r, alg) ?? []),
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
			const made = await generate(alg);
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
					const signsFrom = immediately || !current ? now : now + overlapMs;
					for (const row of all) {
						if (gone.includes(row)) continue;
						if (row.id !== current?.id && row.retiredAt !== null) continue;
						db.update(table)
							.set({ retiredAt: signsFrom + tailMs })
							.where(eq(table.id, row.id))
							.run();
					}
					insert(made, now, signsFrom);
					record?.(made.kid);
					return { kid: made.kid, signsFrom };
				})
				.immediate();
		},
	};

	return {
		...keys,
		async privateJwks() {
			// makes the first key, takes away what has left the list, and says whether the signing one opens
			const first = await keys.signing();
			if (!first) return null;
			const now = clock();
			const listed = rows()
				.filter((r) => !isRetired(r, now))
				.sort(
					(a, b) => Number(b.id === first.kid) - Number(a.id === first.kid),
				);
			const found: JWK[] = [];
			for (const row of listed) {
				try {
					const jwk = sealed(row.id);
					if (jwk) found.push({ ...jwk, kid: row.id, use: "sig", alg });
				} catch {
					// one that does not open is not given out
				}
			}
			return found;
		},
	};
}
