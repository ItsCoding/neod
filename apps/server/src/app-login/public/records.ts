import { createHash } from "node:crypto";
import type { RecordModel } from "@neo/shared";
import { and, count, eq, gt, isNull, not, type SQL, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { oidcRecord } from "../../db/schema.js";

// What the public sign-in keeps with neod: sessions, grants, codes and tokens. The id of a code or token is its value, so
// only the SHA-256 of an id is stored, and `jti`, which repeats it, is left out of what is written. A row that ran out is
// none, whether the sweep has taken it away or not.

/** More than this and a new one is refused: strangers cannot make neod's database grow. */
export const RECORDS_MAX = 2000;
/** As many as one person holds: nobody fills the room of the others. */
export const RECORDS_PER_PERSON = 100;
/** How long the end of a person's sign-ins is remembered: longer than a passkey answer waits to be followed. */
const ENDED_KEPT_MS = 15 * 60_000;
/** The row that remembers it. Not a model of the provider's: no call over the socket names it. */
const ENDED = "Ended";

/**
 * A row runs from when it was written to `expiresAt`. One with longer to go than its model ever gets (the provider's `ttl`,
 * in seconds: 60 for a code, 300 for a token, 600 otherwise) was written while the clock was ahead: it has run out.
 * Not so the note of an end: it takes away, so it is never dropped early (see `endedAt`).
 */
const running = (now: number) =>
	and(
		gt(oidcRecord.expiresAt, now),
		sql`(${oidcRecord.model} = ${ENDED} or ${oidcRecord.expiresAt} <= ${now} + case ${oidcRecord.model} when 'AuthorizationCode' then 60000 when 'AccessToken' then 300000 else 600000 end)`,
	);

export interface Records {
	upsert(
		model: RecordModel,
		id: string,
		payload: Record<string, unknown>,
		expiresInS: number,
	): "stored" | "full";
	/** As stored, with `jti` put back and `consumed` once used. */
	find(model: RecordModel, id: string): Record<string, unknown> | null;
	/** As `find`, without `jti`: the id is not known. */
	findByUid(model: RecordModel, uid: string): Record<string, unknown> | null;
	/** True once: false for one used before, run out or never made. */
	consume(model: RecordModel, id: string): boolean;
	destroy(model: RecordModel, id: string): void;
	revokeByGrantId(grantId: string): void;
	/** Ends what a person holds, at one app or at all; how many rows. */
	endFor(personId: string, clientId?: string): number;
	/** When all of a person's sign-ins were last ended, as long as that matters; else null. */
	endedAt(personId: string): number | null;
	/** Ends what anybody holds at an app. */
	endClient(clientId: string): number;
	sweep(): void;
}

const hash = (id: string) => createHash("sha256").update(id).digest("hex");

const textOf = (value: unknown) => (typeof value === "string" ? value : null);

export function createRecords(db: Db, clock: () => number): Records {
	const at = (model: RecordModel, id: string) =>
		and(eq(oidcRecord.model, model), eq(oidcRecord.idHash, hash(id)));

	const one = (where: SQL | undefined) =>
		db
			.select()
			.from(oidcRecord)
			.where(and(where, running(clock())))
			.get();

	const out = (row: typeof oidcRecord.$inferSelect) => ({
		...row.payload,
		...(row.consumedAt === null
			? {}
			: { consumed: Math.floor(row.consumedAt / 1000) }),
	});

	const sweep = () => {
		db.delete(oidcRecord)
			.where(not(running(clock()) as SQL))
			.run();
	};

	const kept = () =>
		db.select({ n: count() }).from(oidcRecord).get()?.n ?? RECORDS_MAX;

	const keptFor = (personId: string) =>
		db
			.select({ n: count() })
			.from(oidcRecord)
			.where(eq(oidcRecord.personId, personId))
			.get()?.n ?? RECORDS_PER_PERSON;

	const remove = (where: SQL | undefined): number =>
		db.delete(oidcRecord).where(where).run().changes;

	/** Notes that everything a person had open ends now. */
	const noteEnd = (personId: string) => {
		const values = {
			payload: { at: clock() },
			expiresAt: clock() + ENDED_KEPT_MS,
		};
		db.insert(oidcRecord)
			.values({ model: ENDED, idHash: hash(personId), ...values })
			.onConflictDoUpdate({
				target: [oidcRecord.model, oidcRecord.idHash],
				set: values,
			})
			.run();
	};

	return {
		upsert(model, id, payload, expiresInS) {
			const { jti: _, ...rest } = payload;
			const values = {
				payload: rest,
				grantId: textOf(rest.grantId),
				uid: textOf(rest.uid),
				personId: textOf(rest.accountId),
				clientId: textOf(rest.clientId),
				expiresAt: clock() + expiresInS * 1000,
			};
			return db.$client
				.transaction(() => {
					const there = db
						.select({ n: sql<number>`1` })
						.from(oidcRecord)
						.where(at(model, id))
						.get();
					const person = values.personId;
					const full = () =>
						kept() >= RECORDS_MAX ||
						(person !== null && keptFor(person) >= RECORDS_PER_PERSON);
					if (!there && full()) {
						sweep();
						if (full()) return "full" as const;
					}
					db.insert(oidcRecord)
						.values({ model, idHash: hash(id), ...values })
						.onConflictDoUpdate({
							target: [oidcRecord.model, oidcRecord.idHash],
							set: values,
						})
						.run();
					return "stored" as const;
				})
				.immediate();
		},

		find(model, id) {
			const row = one(at(model, id));
			return row ? { ...out(row), jti: id } : null;
		},

		findByUid(model, uid) {
			const row = one(
				and(eq(oidcRecord.model, model), eq(oidcRecord.uid, uid)),
			);
			return row ? out(row) : null;
		},

		consume(model, id) {
			const now = clock();
			// one statement: of any number asking at once, one gets it
			return (
				db
					.update(oidcRecord)
					.set({ consumedAt: now })
					.where(
						and(at(model, id), isNull(oidcRecord.consumedAt), running(now)),
					)
					.run().changes === 1
			);
		},

		destroy(model, id) {
			remove(at(model, id));
		},

		revokeByGrantId(grantId) {
			remove(eq(oidcRecord.grantId, grantId));
		},

		endFor(personId, clientId) {
			const removed = remove(
				and(
					eq(oidcRecord.personId, personId),
					clientId === undefined
						? undefined
						: eq(oidcRecord.clientId, clientId),
				),
			);
			// an app taken is read again at every look; this is for a sign-in that has not arrived here yet
			if (clientId === undefined) noteEnd(personId);
			return removed;
		},

		endedAt(personId) {
			const at = one(
				and(eq(oidcRecord.model, ENDED), eq(oidcRecord.idHash, hash(personId))),
			)?.payload.at;
			if (typeof at !== "number") return null;
			const now = clock();
			if (at <= now) return at;
			// noted while the clock was ahead: it counts from now on, so it ends what is open and keeps nobody out after
			noteEnd(personId);
			return now;
		},

		endClient(clientId) {
			return remove(eq(oidcRecord.clientId, clientId));
		},

		sweep,
	};
}
