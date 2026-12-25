import { randomUUID } from "node:crypto";
import {
	DEFAULT_LOGIN_POLICY,
	LoginPolicy,
	ownerRefOf,
	ownerSlotOf,
	type RouteOwner,
} from "@neo/shared";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { appAssistantAccess, appClient, appGrant } from "../db/schema.js";
import { forgetOtherNeod } from "../gateway/other-neod.js";
import { endAccess } from "./guest-access.js";

// The addresses that ask for sign-in (`app_client`), by the owner of the route: routes are deleted and made again. Read for
// every request, never kept in memory.

export interface LoginClient {
	id: string;
	name: string;
	policy: LoginPolicy;
	/** The owner's word that ports neod cannot see do not matter here. */
	portsConfirmed: boolean;
}

const ofOwner = (owner: RouteOwner) =>
	and(
		eq(appClient.ownerKind, owner.kind),
		eq(appClient.ownerRef, ownerRefOf(owner)),
		eq(appClient.ownerSlot, ownerSlotOf(owner)),
	);

/** What is stored for this owner, switched on or off; null: nothing, or unreadable. */
export function storedClient(
	db: Db,
	owner: RouteOwner,
): (LoginClient & { enabled: boolean }) | null {
	const row = db.select().from(appClient).where(ofOwner(owner)).get();
	if (!row) return null;
	const policy = LoginPolicy.safeParse(row.policy);
	return policy.success
		? {
				id: row.id,
				name: row.name,
				policy: policy.data,
				enabled: row.enabled,
				portsConfirmed: row.portsConfirmed,
			}
		: null;
}

/** The sign-in rules of the address this owner has; null: none, switched off or unreadable (the address stays closed). */
export function clientOf(db: Db, owner: RouteOwner): LoginClient | null {
	const stored = storedClient(db, owner);
	if (!stored?.enabled) return null;
	const { enabled: _, ...client } = stored;
	return client;
}

/** Stores the sign-in rules of an address; its id stays the same for as long as the owner of the route does. */
export function saveClient(
	db: Db,
	now: number,
	owner: RouteOwner,
	input: {
		name: string;
		policy: LoginPolicy;
		enabled: boolean;
		/** Omitted: what is stored stays. */
		portsConfirmed?: boolean;
	},
): string {
	const values = {
		name: input.name,
		policy: LoginPolicy.parse(input.policy),
		enabled: input.enabled,
		updatedAt: now,
		...(input.portsConfirmed === undefined
			? {}
			: { portsConfirmed: input.portsConfirmed }),
	};
	const found = db
		.select({ id: appClient.id })
		.from(appClient)
		.where(ofOwner(owner))
		.get();
	if (found) {
		db.update(appClient).set(values).where(eq(appClient.id, found.id)).run();
		// Switched off ends the sign-ins: switching it on again must not bring them back.
		if (!input.enabled)
			db.delete(appGrant).where(eq(appGrant.clientId, found.id)).run();
		return found.id;
	}
	const id = randomUUID();
	db.insert(appClient)
		.values({
			id,
			ownerKind: owner.kind,
			ownerRef: ownerRefOf(owner),
			ownerSlot: ownerSlotOf(owner),
			createdAt: now,
			...values,
		})
		.run();
	return id;
}

/** A `login` address has rules of sign-in: the strict ones are made when it has none. What is stored stays as it is. */
export function ensureClient(
	db: Db,
	now: number,
	owner: RouteOwner,
	name: string,
): void {
	if (
		db.select({ id: appClient.id }).from(appClient).where(ofOwner(owner)).get()
	)
		return;
	saveClient(db, now, owner, {
		name,
		policy: DEFAULT_LOGIN_POLICY,
		enabled: true,
	});
}

/**
 * Ends the Assistant's leaves at an address whose sign-in or name is switched off: the owner's OK was for that address
 * with its sign-in, so switched on again it is asked for again. Without `slot`, at every address of the owner.
 */
export function endLeaves(
	db: Db,
	now: number,
	kind: RouteOwner["kind"],
	ref: string,
	slot?: string,
): void {
	const ofAddress = db
		.select({ id: appClient.id })
		.from(appClient)
		.where(
			and(
				eq(appClient.ownerKind, kind),
				eq(appClient.ownerRef, ref),
				...(slot === undefined ? [] : [eq(appClient.ownerSlot, slot)]),
			),
		);
	const ended = db
		.update(appAssistantAccess)
		.set({ endedAt: now })
		.where(
			and(
				isNull(appAssistantAccess.endedAt),
				gt(appAssistantAccess.expiresAt, now),
				inArray(appAssistantAccess.clientId, ofAddress),
			),
		)
		.returning({ host: appAssistantAccess.host })
		.all();
	for (const { host } of ended)
		writeAudit(db, now, {
			action: "app-login.assistant.ended",
			target: host,
		});
}

/**
 * The owner's word about ports neod cannot see was about the thing the address led to: it goes with the address, or when
 * the address leads elsewhere. Without `slot`, for every address of the owner. The mark of another neod goes the same
 * way (`gateway/other-neod.ts`).
 */
export function forgetPortsWord(
	db: Db,
	kind: RouteOwner["kind"],
	ref: string,
	slot?: string,
): void {
	forgetOtherNeod(db, kind, ref, slot);
	db.update(appClient)
		.set({ portsConfirmed: false })
		.where(
			and(
				eq(appClient.ownerKind, kind),
				eq(appClient.ownerRef, ref),
				...(slot === undefined ? [] : [eq(appClient.ownerSlot, slot)]),
			),
		)
		.run();
}

/**
 * A new id, and with it a new audience, for an address that now leads somewhere else: an app's pass is good for its id, so
 * what was made for the old place counts for nothing at the new one. Its sign-ins end. Without `slot`, every address of
 * the owner. Guests lose the address with it, with or without sign-in rules of its own. Returns what puts the old ids
 * back, for a change that is taken back; a guest's right does not come back, the owner gives it again.
 */
export function renewClient(
	db: Db,
	kind: RouteOwner["kind"],
	ref: string,
	slot?: string,
	clock?: () => number,
): () => void {
	const rename = (from: string, to: string) =>
		db.transaction((tx) => {
			tx.delete(appGrant).where(eq(appGrant.clientId, from)).run();
			tx.update(appClient).set({ id: to }).where(eq(appClient.id, from)).run();
		});
	const made = db.transaction(() => {
		endAccess(db, kind, ref, slot, clock);
		const rows = db
			.select({ id: appClient.id })
			.from(appClient)
			.where(
				and(
					eq(appClient.ownerKind, kind),
					eq(appClient.ownerRef, ref),
					...(slot === undefined ? [] : [eq(appClient.ownerSlot, slot)]),
				),
			)
			.all();
		const renewed = rows.map(({ id }) => ({ id, next: randomUUID() }));
		for (const { id, next } of renewed) rename(id, next);
		return renewed;
	});
	return () => {
		for (const { id, next } of made) rename(next, id);
	};
}

/** The sign-in pages call an address by its name: one that got another is called by the new one. */
export function nameClient(db: Db, owner: RouteOwner, name: string): void {
	db.update(appClient).set({ name }).where(ofOwner(owner)).run();
}

/** Takes back what let visitors pass without a sign-in: a later `login` of this owner starts without it. */
export function closeOpenings(db: Db, now: number, owner: RouteOwner): void {
	const row = db.select().from(appClient).where(ofOwner(owner)).get();
	const policy = LoginPolicy.safeParse(row?.policy);
	if (!row || !policy.success) return;
	if (!policy.data.skipLan && policy.data.openPaths.length === 0) return;
	db.update(appClient)
		.set({
			policy: { ...policy.data, skipLan: false, openPaths: [] },
			updatedAt: now,
		})
		.where(eq(appClient.id, row.id))
		.run();
}
