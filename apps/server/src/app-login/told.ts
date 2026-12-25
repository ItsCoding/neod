import {
	DEFAULT_LOGIN_POLICY,
	type GatewayRoute,
	NeoError,
	ownerSlotOf,
	type RouteAuth,
	type RouteOwner,
	type RouteUpstream,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { publicHostname, stackExposure } from "../db/schema.js";
import { otherNeodsOf } from "../gateway/other-neod.js";
import { type Opening, sameOwner } from "../gateway/routes.js";
import { storedClient } from "./clients.js";
import { guestsOf } from "./guest-access.js";
import { identityHeld } from "./ports.js";
import { publicName, targetOf } from "./public-names.js";

// Where an app is told who signed in. Such an app may take a request without a name for its owner's, so a second way to it
// that tells none is the owner's to open: at a home address as at a public name.

/**
 * What a name or an address leads to, as far as the app behind it goes: a port of a stack's service, or a port of a machine
 * or of a host of the network.
 */
export type AppPlace =
	| { stack: string; service: string; port: number }
	| { stack?: undefined; machine?: string; host?: string; port: number };

export function samePlace(a: AppPlace, b: AppPlace): boolean {
	if (a.port !== b.port) return false;
	if (a.stack !== undefined || b.stack !== undefined)
		return (
			a.stack !== undefined &&
			b.stack !== undefined &&
			a.stack === b.stack &&
			a.service === b.service
		);
	return (
		(a.machine !== undefined && a.machine === b.machine) ||
		(a.host !== undefined && a.host === b.host)
	);
}

/** The same place at the same address: a machine keeps its place when its address changes, what is pinned does not. */
const sameTarget = (a: AppPlace, b: AppPlace) =>
	samePlace(a, b) &&
	(a.stack !== undefined || b.stack !== undefined || a.host === b.host);

/** Where a home address leads; null: the panel, VS Code, or a name of a stack that neod does not have. */
export function homePlace(
	db: Db,
	route: { owner: RouteOwner; upstream?: RouteUpstream | undefined },
): AppPlace | null {
	const owner = route.owner;
	if (owner.kind === "stack") {
		// by way of its row: a stack's upstream is its container's address, which a deploy changes
		const row = db
			.select({ service: stackExposure.service, port: stackExposure.port })
			.from(stackExposure)
			.where(
				and(
					eq(stackExposure.stackId, owner.id),
					eq(stackExposure.id, ownerSlotOf(owner)),
				),
			)
			.get();
		return row ? { stack: owner.id, ...row } : null;
	}
	if (owner.kind !== "machine" && owner.kind !== "app") return null;
	const upstream = route.upstream;
	if (!upstream || !("host" in upstream)) return null;
	return {
		host: upstream.host,
		port: upstream.port,
		...(owner.kind === "machine" && { machine: owner.uuid }),
	};
}

/** Where a public name leads; null: nowhere neod knows. */
export function publicPlace(name: {
	kind: string;
	stackId: string | null;
	machineId: string | null;
	service: string | null;
	port: number | null;
	/** The pinned address of a machine's name, where it is known. */
	host?: string | null | undefined;
}): AppPlace | null {
	if (name.port === null) return null;
	if (name.kind === "stack")
		return {
			stack: name.stackId ?? "",
			service: name.service ?? "",
			port: name.port,
		};
	return {
		port: name.port,
		...(name.machineId !== null && { machine: name.machineId }),
		...(name.host && { host: name.host }),
	};
}

/** A home address or a public name that tells the app who signed in. */
export interface Told {
	/** The label at home, or the hostname of a public name. */
	at: string;
	home: boolean;
	/** It is set to tell and is held: a word about its ports is missing, or it has a direct port. */
	held?: boolean;
}

/**
 * What tells the app at `place` who is there, other than `self`; null: nothing does. A public name counts switched off or
 * not. An address marked as another neod is told nothing.
 */
export function toldAt(
	db: Db,
	routes: readonly GatewayRoute[],
	place: AppPlace | null,
	self: { owner?: RouteOwner | undefined; id?: string | null | undefined } = {},
): Told | null {
	if (!place) return null;
	const home = homeAt(db, routes, place, self.owner);
	if (home !== null) return { ...home, home: true };
	const row = db
		.select()
		.from(publicHostname)
		.all()
		.find((row) => {
			if (row.id === self.id || !publicName(db, row.id).tellApp) return false;
			const there = publicPlace({ ...row, host: row.machineHost });
			return there !== null && samePlace(place, there);
		});
	if (!row) return null;
	return { at: row.hostname, home: false, held: nameHeld(db, row) };
}

/** Whether a name that is set to tell does not now. */
function nameHeld(db: Db, row: typeof publicHostname.$inferSelect): boolean {
	const owner: RouteOwner =
		row.kind === "machine"
			? { kind: "machine", uuid: row.machineId ?? "" }
			: { kind: "stack", id: row.stackId ?? "" };
	return (
		identityHeld(db, owner, {
			policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
			portsConfirmed: publicName(db, row.id).confirmedTarget === targetOf(row),
		}) !== null
	);
}

const homeHeld = (db: Db, owner: RouteOwner): boolean => {
	const stored = storedClient(db, owner);
	return stored !== null && identityHeld(db, owner, stored) !== null;
};

const tells = (db: Db, owner: RouteOwner) =>
	storedClient(db, owner)?.policy.tellApp === true;

/** The home address with sign-in that tells the app at `place`. */
function homeAt(
	db: Db,
	routes: readonly GatewayRoute[],
	place: AppPlace,
	self: RouteOwner | undefined,
): { at: string; held: boolean } | null {
	if (place.stack !== undefined) {
		// the rows, not the routes: a name has its row before the gateway has its route
		const rows = db
			.select()
			.from(stackExposure)
			.where(
				and(
					eq(stackExposure.stackId, place.stack),
					eq(stackExposure.service, place.service),
					eq(stackExposure.port, place.port),
					eq(stackExposure.auth, "login"),
				),
			)
			.all();
		const ownerOf = (row: (typeof rows)[number]) =>
			({ kind: "stack", id: row.stackId, slot: row.id }) as const;
		const found = rows.find(
			(row) =>
				!(self && sameOwner(ownerOf(row), self)) && tells(db, ownerOf(row)),
		);
		return found
			? { at: found.label, held: homeHeld(db, ownerOf(found)) }
			: null;
	}
	const marked = otherNeodsOf(db, routes);
	const found = routes.find((route) => {
		if (route.auth !== "login" || marked.has(route.id)) return false;
		if (route.owner.kind !== "machine" && route.owner.kind !== "app")
			return false;
		if (self && sameOwner(route.owner, self)) return false;
		const there = homePlace(db, route);
		return there !== null && samePlace(place, there) && tells(db, route.owner);
	});
	return found ? { at: found.label, held: homeHeld(db, found.owner) } : null;
}

/** What is so at the telling address. */
const toldAbout = (told: Told): string =>
	told.held
		? `${told.at} is set to tell the app who signed in`
		: `At ${told.at} the app knows who is there`;

/** What the step says of a way beside `told` that names nobody. */
export const toldSentence = (told: Told, at: string): string =>
	`${toldAbout(told)}. At ${at} neod tells it no name, and it may treat a visitor as its owner`;

/** The owner's step for a way to `place` that tells nobody, named `at`; null: nothing tells the app there. */
export function toldOpening(
	db: Db,
	routes: readonly GatewayRoute[],
	place: AppPlace | null,
	at: string,
	self?: { owner?: RouteOwner | undefined; id?: string | null | undefined },
): Opening | null {
	const told = toldAt(db, routes, place, self);
	return told
		? {
				what: toldSentence(told, at),
				label: at,
				instead: endTelling(told),
				refusal: endTelling(told),
			}
		: null;
}

/** How the telling there is switched off. */
const switchOff = (told: Told): string =>
	told.home
		? `switch "Tell the app" off at ${told.at}`
		: `switch "Tell the app" off for ${told.at} (sudo neo app-login public ${told.at} tell off)`;

/** The way to do without the second way, for a call that cannot carry the password step. */
export const endTelling = (told: Told): string =>
	told.home
		? `${switchOff(told)} first, or leave it as it is`
		: `end the telling first (sudo neo app-login public ${told.at} tell off), or leave it as it is`;

/**
 * Whether this address tells its app who signed in. A desktop-only one with that setting does so as soon as it asks for a
 * sign-in again; an open one does not.
 */
const addressTells = (
	db: Db,
	address: { owner: RouteOwner; auth: RouteAuth },
) => address.auth !== "none" && tells(db, address.owner);

// A guest is never the app's owner, so none of the two below is a step the password can take: they refuse.

/**
 * Throws INVALID where `route` tells its app no name while another way to the same app does: the app may treat a guest at
 * `route` as its owner. For giving a guest this address (`has` false) and for switching on a guest who has it.
 */
export function assertGuestIsNamed(
	db: Db,
	routes: readonly GatewayRoute[],
	route: GatewayRoute,
	has: boolean,
): void {
	if (addressTells(db, route) || otherNeodsOf(db, [route]).size > 0) return;
	const told = toldAt(db, routes, homePlace(db, route), { owner: route.owner });
	if (!told) return;
	const way =
		route.auth === "login"
			? `Switch "Tell the app" on at ${route.label} too`
			: `Give ${route.label} the sign-in with "Tell the app" first`;
	// while it is held, telling here too may be refused for what holds it: switching it off there is the other way
	const ways = [
		way,
		...(told.held ? [`or ${switchOff(told)}`] : []),
		...(has ? [`or take ${route.label} from them`] : []),
	].join(", ");
	throw new NeoError(
		"INVALID",
		`${toldAbout(told)}. At ${route.label} neod tells it no name, and it may treat a guest as its owner. ${ways}.`,
	);
}

/** The same for a public name that is switched to telling, or a telling one that is pointed somewhere else. */
export function assertNoGuestLeftNamelessByName(
	db: Db,
	routes: readonly GatewayRoute[],
	before: Parameters<typeof publicPlace>[0] & { tellApp?: boolean | undefined },
	after: Parameters<typeof publicPlace>[0] & { tellApp?: boolean | undefined },
): void {
	if (!after.tellApp) return;
	const from = publicPlace(before);
	const to = publicPlace(after);
	if (before.tellApp && from && to && sameTarget(from, to)) return;
	// what was beside it where it led is as it was
	assertNoGuestLeftNameless(
		db,
		routes,
		to,
		undefined,
		before.tellApp ? from : null,
	);
}

/**
 * Whether this home address, which tells its app no name, comes to lead to another app that is told one. Its guests were
 * given what it led to before: they do not come along.
 */
export function arrivesAtTold(
	db: Db,
	routes: readonly GatewayRoute[],
	address: GatewayRoute,
	upstream: RouteUpstream,
): boolean {
	const { owner } = address;
	// (a stack's name loses its guests with every change of what it leads to, where that change is made)
	if (owner.kind !== "machine" && owner.kind !== "app") return false;
	const marked = otherNeodsOf(db, [address]).size > 0;
	// the mark goes with such a move, and with it an address that tells is checked as a told one that moves
	if (addressTells(db, address) && !marked) return false;
	if (guestsOf(db, owner).length === 0) return false;
	const from = homePlace(db, address);
	const to = homePlace(db, { owner, upstream });
	if (!to || (from && sameTarget(from, to))) return false;
	const told = toldAt(db, routes, to, { owner });
	return told !== null && told.at !== toldAt(db, routes, from, { owner })?.at;
}

/**
 * Throws INVALID where taking the mark of another neod off `route` would leave a guest without a name at a told app: at
 * this address, or at another one once this one tells. While it is marked "Tell the app" cannot be switched on here.
 */
export function assertMarkMayGo(
	db: Db,
	routes: readonly GatewayRoute[],
	route: GatewayRoute,
): void {
	if (addressTells(db, route)) {
		assertNoGuestLeftNameless(db, routes, homePlace(db, route), route);
		return;
	}
	if (guestsOf(db, route.owner).length === 0) return;
	const told = toldAt(db, routes, homePlace(db, route), { owner: route.owner });
	if (!told) return;
	throw new NeoError(
		"INVALID",
		`${toldAbout(told)}. Without the mark neod tells ${route.label} no name, and a guest has it, whom the app may treat as its owner. Take ${route.label} from the guests first (sudo neo app-login guest take <short name> ${route.label}), or ${switchOff(told)}.`,
	);
}

/** The addresses at `place` other than `self` that a guest has and that tell the app no name. */
function namelessWithGuests(
	db: Db,
	routes: readonly GatewayRoute[],
	place: AppPlace,
	self: RouteOwner | undefined,
): { label: string; owner: RouteOwner }[] {
	// a stack's names by their rows, as above: one that is switched off keeps its guests
	const there =
		place.stack !== undefined
			? db
					.select()
					.from(stackExposure)
					.where(
						and(
							eq(stackExposure.stackId, place.stack),
							eq(stackExposure.service, place.service),
							eq(stackExposure.port, place.port),
						),
					)
					.all()
					.map((row) => ({
						label: row.label,
						auth: row.auth,
						owner: {
							kind: "stack",
							id: row.stackId,
							slot: row.id,
						} as RouteOwner,
					}))
			: routes.filter((route) => {
					if (route.owner.kind !== "machine" && route.owner.kind !== "app")
						return false;
					const at = homePlace(db, route);
					return at !== null && samePlace(place, at);
				});
	const marked = otherNeodsOf(db, routes);
	const markedOwners = routes.filter((route) => marked.has(route.id));
	return there.filter(
		(address) =>
			!(self && sameOwner(address.owner, self)) &&
			!markedOwners.some((route) => sameOwner(route.owner, address.owner)) &&
			!addressTells(db, address) &&
			guestsOf(db, address.owner).length > 0,
	);
}

/**
 * Throws INVALID where the app at `place` would begin to be told who is there while a guest has another address of it that
 * tells nothing. `self` is the address that begins to tell; none for a public name. The sentence says what to do: the
 * telling is switched on at the other address first where nothing else stands in the way of that, and otherwise the guests
 * are taken from it and given it again afterwards.
 */
export function assertNoGuestLeftNameless(
	db: Db,
	routes: readonly GatewayRoute[],
	place: AppPlace | null,
	self?: { owner: RouteOwner; auth: RouteAuth },
	/** Where the telling address led before: what was nameless beside it there is not asked about again. */
	was: AppPlace | null = null,
): void {
	if (!place) return;
	const before = was ? namelessWithGuests(db, routes, was, self?.owner) : [];
	const [other, ...more] = namelessWithGuests(
		db,
		routes,
		place,
		self?.owner,
	).filter((now) => !before.some((then) => sameOwner(then.owner, now.owner)));
	if (!other) return;
	const inTheWay =
		more.length > 0 ||
		(self !== undefined &&
			!addressTells(db, self) &&
			guestsOf(db, self.owner).length > 0);
	const way =
		!inTheWay && routes.some((route) => sameOwner(route.owner, other.owner))
			? `Switch "Tell the app" on at ${other.label} first, or take ${other.label} from the guests.`
			: `Take ${other.label} from the guests first, and give it to them again once "Tell the app" is on here and there.`;
	throw new NeoError(
		"INVALID",
		`At ${other.label} neod tells the app no name, and a guest has that address: once the app knows who is there, it may treat them as its owner. ${way}`,
	);
}
