import type { PasskeyRefusal } from "@neo/shared";
import { stillRuns } from "@neo/shared";
import { eq } from "drizzle-orm";
import { writeAudit } from "../../auth/audit.js";
import type { Db } from "../../db/open.js";
import { appPasskey, appPerson, audit, oidcClient } from "../../db/schema.js";

// What the activity log says about sign-ins from outside: who, which app, from which address and with which passkey.
// Names and ids only. What a stranger can do as often as they like is one line with a count.

/** One line per key in this time. */
export const LOG_SPAN_MS = 10 * 60_000;
/** More lines of refusals than this in one time span are counted in one line together. */
export const REFUSED_LINES_MAX = 50;

const ACTOR = "sign-in";
const OTHERS = "others";

export interface SignInLog {
	/** A passkey that opened an app. */
	passkey(entry: {
		sub: string;
		client: string;
		ip?: string;
		passkeyId: string;
	}): void;
	/** An app was given a code: the one a passkey just asked for says nothing new, any other is a single sign-on. */
	code(entry: { sub: string; client: string; ip?: string }): void;
	refused(entry: {
		sub?: string;
		client?: string;
		ip?: string;
		reason: PasskeyRefusal["reason"];
	}): void;
}

export function createSignInLog(db: Db, clock: () => number): SignInLog {
	const appOf = (id: string | undefined) => {
		const row =
			id === undefined
				? undefined
				: db
						.select({ name: oidcClient.name })
						.from(oidcClient)
						.where(eq(oidcClient.id, id))
						.get();
		// only an app that is registered is named
		return row ? { client: id, app: row.name } : {};
	};
	const personOf = (id: string | undefined) => {
		const row =
			id === undefined
				? undefined
				: db
						.select({ name: appPerson.shortName })
						.from(appPerson)
						.where(eq(appPerson.id, id))
						.get();
		return row ? { person: row.name } : {};
	};

	/** The passkey sign-ins whose code has not been asked for yet. */
	const fresh = new Map<string, number>();
	/** The single sign-ons written in this time span. */
	const again = new Map<string, number>();
	/** The refusal lines of this time span. */
	const refusals = new Map<
		string,
		{ row: number; detail: Record<string, unknown>; until: number }
	>();
	const forget = <T>(map: Map<string, T>, until: (value: T) => number) => {
		for (const [key, value] of map)
			if (!stillRuns(until(value), clock(), LOG_SPAN_MS)) map.delete(key);
	};

	return {
		passkey({ sub, client, ip, passkeyId }) {
			const key = db
				.select({ name: appPasskey.name })
				.from(appPasskey)
				.where(eq(appPasskey.id, passkeyId))
				.get();
			forget(fresh, (until) => until);
			fresh.set(`${sub} ${client}`, clock() + LOG_SPAN_MS);
			writeAudit(db, clock(), {
				actor: ACTOR,
				action: "signin.signed-in",
				target: sub,
				ip,
				detail: {
					...personOf(sub),
					...appOf(client),
					passkey: key?.name,
				},
			});
		},

		code({ sub, client, ip }) {
			forget(fresh, (until) => until);
			forget(again, (until) => until);
			if (fresh.delete(`${sub} ${client}`)) return;
			const key = `${sub} ${client} ${ip}`;
			if (again.has(key)) return;
			again.set(key, clock() + LOG_SPAN_MS);
			writeAudit(db, clock(), {
				actor: ACTOR,
				action: "signin.signed-in",
				target: sub,
				ip,
				detail: { ...personOf(sub), ...appOf(client), singleSignOn: true },
			});
		},

		refused({ sub, client, ip, reason }) {
			forget(refusals, (line) => line.until);
			let key = sub ?? ip ?? "";
			const others = !refusals.has(key) && refusals.size >= REFUSED_LINES_MAX;
			if (others) key = OTHERS;
			const line = refusals.get(key);
			if (line) {
				line.detail = { ...line.detail, count: Number(line.detail.count) + 1 };
				db.update(audit)
					.set({ detail: line.detail })
					.where(eq(audit.id, line.row))
					.run();
				return;
			}
			const detail: Record<string, unknown> = others
				? { others: true, count: 1 }
				: { ...personOf(sub), ...appOf(client), reason, count: 1 };
			writeAudit(db, clock(), {
				actor: ACTOR,
				action: "signin.refused",
				target: others ? undefined : sub,
				ip: others ? undefined : ip,
				detail,
			});
			const row = db.$client
				.prepare("select last_insert_rowid() as id")
				.get() as { id: number };
			refusals.set(key, { row: row.id, detail, until: clock() + LOG_SPAN_MS });
		},
	};
}
