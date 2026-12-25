import {
	type GatewayRoute,
	NeoError,
	ownerRefOf,
	ownerSlotOf,
	type RouteOwner,
} from "@neo/shared";
import { and, eq, ne } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import {
	appAccess,
	appClient,
	appPerson,
	stackExposure,
} from "../db/schema.js";
import type { By } from "./guests.js";
import { createRecords } from "./public/records.js";

// Which guest may open which address. A right is kept by the owner of the route, not by the route's id: routes are deleted
// and made again, and the ids of stacks, names, machines and apps are not given out twice. Read at every call, never kept in
// memory, so that taking it away works at the next request.

/** What asking for a sign-in on a desktop-only address opens, when a guest was given it. */
export const GUESTS_GET_IN = "the guests you gave this address get in";

/** The addresses a guest can be given: never the panel, never VS Code. */
export function shareable(routes: readonly GatewayRoute[]): GatewayRoute[] {
	return routes.filter(
		(route) => route.owner.kind !== "panel" && route.owner.kind !== "vscode",
	);
}

const keyOf = (kind: string, ref: string, slot: string) =>
	`${kind}\n${ref}\n${slot}`;

const rightOf = (personId: string, owner: RouteOwner) =>
	and(
		eq(appAccess.personId, personId),
		eq(appAccess.ownerKind, owner.kind),
		eq(appAccess.ownerRef, ownerRefOf(owner)),
		eq(appAccess.ownerSlot, ownerSlotOf(owner)),
	);

/** The guest's state; NOT_FOUND for anybody else, the owner included. */
function guestState(db: Db, personId: string) {
	const row = db
		.select({ state: appPerson.state })
		.from(appPerson)
		.where(and(eq(appPerson.id, personId), eq(appPerson.kind, "guest")))
		.get();
	if (!row) throw new NeoError("NOT_FOUND", "There is no such guest.");
	return row.state;
}

const note = (
	db: Db,
	now: number,
	action: string,
	personId: string,
	route: GatewayRoute,
	by: By,
) =>
	writeAudit(db, now, {
		action,
		target: personId,
		...(by.actor === undefined ? {} : { actor: by.actor }),
		...(by.ip === undefined ? {} : { ip: by.ip }),
		detail: { ...by.detail, route: route.id },
	});

/** Gives a guest an address. Nothing about the address changes: whether it asks for a sign-in is decided on the address. */
export function giveAccess(
	db: Db,
	now: number,
	personId: string,
	route: GatewayRoute,
	by: By,
): void {
	if (shareable([route]).length === 0)
		throw new NeoError(
			"INVALID",
			"neod's own page and VS Code are never given to a guest.",
		);
	db.transaction(() => {
		if (guestState(db, personId) === "removed")
			throw new NeoError(
				"CONFLICT",
				"This guest was removed. Bring them back first.",
			);
		db.insert(appAccess)
			.values({
				personId,
				ownerKind: route.owner.kind,
				ownerRef: ownerRefOf(route.owner),
				ownerSlot: ownerSlotOf(route.owner),
				createdAt: now,
			})
			.onConflictDoNothing()
			.run();
		note(db, now, "guest.app.given", personId, route, by);
	});
}

export function takeAccess(
	db: Db,
	now: number,
	personId: string,
	route: GatewayRoute,
	by: By,
): void {
	db.transaction(() => {
		guestState(db, personId);
		db.delete(appAccess).where(rightOf(personId, route.owner)).run();
		// what the public sign-in gave them ends too: they sign in again for what they still have
		createRecords(db, () => now).endFor(personId);
		note(db, now, "guest.app.taken", personId, route, by);
	});
}

/**
 * An address that now leads somewhere else is taken from every guest, whatever their state: they were given what it led to
 * before. Without `slot`, every address of the owner. Only `renewClient` calls this, in its own transaction.
 */
export function endAccess(
	db: Db,
	kind: RouteOwner["kind"],
	ref: string,
	slot?: string,
	/** neod's clock: the end of what a guest had open is noted with it. */
	clock: () => number = Date.now,
): void {
	const theirs = and(
		eq(appAccess.ownerKind, kind),
		eq(appAccess.ownerRef, ref),
		...(slot === undefined ? [] : [eq(appAccess.ownerSlot, slot)]),
	);
	const records = createRecords(db, clock);
	const had = db
		.selectDistinct({ personId: appAccess.personId })
		.from(appAccess)
		.where(theirs)
		.all();
	db.delete(appAccess).where(theirs).run();
	for (const { personId } of had) records.endFor(personId);
}

/** Read at every call: the person is an active guest and has this address. */
export function mayOpen(db: Db, personId: string, owner: RouteOwner): boolean {
	return (
		db
			.select({ id: appPerson.id })
			.from(appAccess)
			.innerJoin(appPerson, eq(appPerson.id, appAccess.personId))
			.where(
				and(
					rightOf(personId, owner),
					eq(appPerson.kind, "guest"),
					eq(appPerson.state, "active"),
				),
			)
			.get() !== undefined
	);
}

/** The addresses among `routes` that this person was given, whatever their state. */
export function accessOf(
	db: Db,
	personId: string,
	routes: readonly GatewayRoute[],
): GatewayRoute[] {
	const had = new Set(
		db
			.select()
			.from(appAccess)
			.where(eq(appAccess.personId, personId))
			.all()
			.map((row) => keyOf(row.ownerKind, row.ownerRef, row.ownerSlot)),
	);
	return shareable(routes).filter(({ owner }) =>
		had.has(keyOf(owner.kind, ownerRefOf(owner), ownerSlotOf(owner))),
	);
}

/** A right on an address that has no route now, so it is in no list of addresses: a stack's name switched off. */
export interface AwayRight {
	/** Names the right for `takeAway`; it says nothing else. */
	key: string;
	/** The label of the address, or the name its sign-in had. */
	name: string;
}

const awayRows = (
	db: Db,
	personId: string,
	routes: readonly GatewayRoute[],
) => {
	const there = new Set(
		routes.map(({ owner }) =>
			keyOf(owner.kind, ownerRefOf(owner), ownerSlotOf(owner)),
		),
	);
	return db
		.select()
		.from(appAccess)
		.where(eq(appAccess.personId, personId))
		.all()
		.filter(
			(row) => !there.has(keyOf(row.ownerKind, row.ownerRef, row.ownerSlot)),
		);
};

/** The rights of this person that wait for their address to come back: it opens to them again when it does. */
export function awayOf(
	db: Db,
	personId: string,
	routes: readonly GatewayRoute[],
): AwayRight[] {
	return awayRows(db, personId, routes).map((row) => {
		const stackName =
			row.ownerKind === "stack"
				? db
						.select({ name: stackExposure.label })
						.from(stackExposure)
						.where(
							and(
								eq(stackExposure.id, row.ownerSlot),
								eq(stackExposure.stackId, row.ownerRef),
							),
						)
						.get()?.name
				: undefined;
		const signInName = () =>
			db
				.select({ name: appClient.name })
				.from(appClient)
				.where(
					and(
						eq(appClient.ownerKind, row.ownerKind),
						eq(appClient.ownerRef, row.ownerRef),
						eq(appClient.ownerSlot, row.ownerSlot),
					),
				)
				.get()?.name;
		return {
			key: `${row.ownerKind}:${row.ownerRef}:${row.ownerSlot}`,
			name: stackName ?? signInName() ?? `${row.ownerKind} ${row.ownerRef}`,
		};
	});
}

/** Takes a right that `awayOf` named. NOT_FOUND when the guest has none under this key. */
export function takeAway(
	db: Db,
	now: number,
	personId: string,
	key: string,
	routes: readonly GatewayRoute[],
	by: By,
): void {
	db.transaction(() => {
		guestState(db, personId);
		const row = awayRows(db, personId, routes).find(
			(r) => `${r.ownerKind}:${r.ownerRef}:${r.ownerSlot}` === key,
		);
		if (!row)
			throw new NeoError("NOT_FOUND", "This guest has no such address.");
		db.delete(appAccess)
			.where(
				and(
					eq(appAccess.personId, personId),
					eq(appAccess.ownerKind, row.ownerKind),
					eq(appAccess.ownerRef, row.ownerRef),
					eq(appAccess.ownerSlot, row.ownerSlot),
				),
			)
			.run();
		createRecords(db, () => now).endFor(personId);
		writeAudit(db, now, {
			action: "guest.app.taken",
			target: personId,
			...(by.actor === undefined ? {} : { actor: by.actor }),
			...(by.ip === undefined ? {} : { ip: by.ip }),
			detail: { ...by.detail, address: key },
		});
	});
}

/** The ids of the guests who were given this address, whatever their state; removed ones are not among them. */
export function guestsOf(db: Db, owner: RouteOwner): string[] {
	return db
		.select({ id: appAccess.personId })
		.from(appAccess)
		.innerJoin(appPerson, eq(appPerson.id, appAccess.personId))
		.where(
			and(
				eq(appAccess.ownerKind, owner.kind),
				eq(appAccess.ownerRef, ownerRefOf(owner)),
				eq(appAccess.ownerSlot, ownerSlotOf(owner)),
				eq(appPerson.kind, "guest"),
				ne(appPerson.state, "removed"),
			),
		)
		.all()
		.map((row) => row.id);
}

export const guestsWithAccess = (db: Db, owner: RouteOwner): number =>
	guestsOf(db, owner).length;

/** Throws NOT_FOUND unless each of these is a guest who was not removed. */
export function assertGuests(db: Db, personIds: readonly string[]): void {
	for (const id of personIds)
		if (guestState(db, id) === "removed")
			throw new NeoError("NOT_FOUND", "There is no such guest.");
}
