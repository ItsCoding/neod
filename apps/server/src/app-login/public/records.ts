import { createHash } from "node:crypto";
import type { RecordModel } from "@neo/shared";
import { and, count, eq, gt, isNull, lte, type SQL, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { oidcRecord } from "../../db/schema.js";

// What the public sign-in keeps with neod: sessions, grants, codes and tokens. The id of a code or token is its value, so
// only the SHA-256 of an id is stored, and `jti`, which repeats it, is left out of what is written. A row that ran out is
// none, whether the sweep has taken it away or not.

/** More than this and a new one is refused: strangers cannot make neod's database grow. */
export const RECORDS_MAX = 2000;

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
			.where(and(where, gt(oidcRecord.expiresAt, clock())))
			.get();

	const out = (row: typeof oidcRecord.$inferSelect) => ({
		...row.payload,
		...(row.consumedAt === null
			? {}
			: { consumed: Math.floor(row.consumedAt / 1000) }),
	});

	const sweep = () => {
		db.delete(oidcRecord).where(lte(oidcRecord.expiresAt, clock())).run();
	};

	const kept = () =>
		db.select({ n: count() }).from(oidcRecord).get()?.n ?? RECORDS_MAX;

	const remove = (where: SQL | undefined): number =>
		db.delete(oidcRecord).where(where).run().changes;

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
					if (!there && kept() >= RECORDS_MAX) {
						sweep();
						if (kept() >= RECORDS_MAX) return "full" as const;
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
						and(
							at(model, id),
							isNull(oidcRecord.consumedAt),
							gt(oidcRecord.expiresAt, now),
						),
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
			return remove(
				and(
					eq(oidcRecord.personId, personId),
					clientId === undefined
						? undefined
						: eq(oidcRecord.clientId, clientId),
				),
			);
		},

		endClient(clientId) {
			return remove(eq(oidcRecord.clientId, clientId));
		},

		sweep,
	};
}
