import {
	type GatewayRoute,
	ownerSlotOf,
	type RouteOwner,
	type RouteUpstream,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { publicHostname, stackExposure } from "../db/schema.js";
import { otherNeodsOf } from "../gateway/other-neod.js";
import { type Opening, sameOwner } from "../gateway/routes.js";
import { storedClient } from "./clients.js";
import { publicName } from "./public-names.js";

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
	if (home !== null) return { at: home, home: true };
	const row = db
		.select()
		.from(publicHostname)
		.all()
		.find((row) => {
			if (row.id === self.id || !publicName(db, row.id).tellApp) return false;
			const there = publicPlace({ ...row, host: row.machineHost });
			return there !== null && samePlace(place, there);
		});
	return row ? { at: row.hostname, home: false } : null;
}

const tells = (db: Db, owner: RouteOwner) =>
	storedClient(db, owner)?.policy.tellApp === true;

/** The label of the home address with sign-in that tells the app at `place`. */
function homeAt(
	db: Db,
	routes: readonly GatewayRoute[],
	place: AppPlace,
	self: RouteOwner | undefined,
): string | null {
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
		return (
			rows.find((row) => {
				const owner = {
					kind: "stack",
					id: row.stackId,
					slot: row.id,
				} as const;
				return !(self && sameOwner(owner, self)) && tells(db, owner);
			})?.label ?? null
		);
	}
	const marked = otherNeodsOf(db, routes);
	return (
		routes.find((route) => {
			if (route.auth !== "login" || marked.has(route.id)) return false;
			if (route.owner.kind !== "machine" && route.owner.kind !== "app")
				return false;
			if (self && sameOwner(route.owner, self)) return false;
			const there = homePlace(db, route);
			return (
				there !== null && samePlace(place, there) && tells(db, route.owner)
			);
		})?.label ?? null
	);
}

/** What the step says of a way beside `told` that names nobody. */
export const toldSentence = (told: Told, at: string): string =>
	`At ${told.at} the app knows who is there. At ${at} neod tells it no name, and it may treat a visitor as its owner`;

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

/** The way to do without the second way, for a call that cannot carry the password step. */
export const endTelling = (told: Told): string =>
	told.home
		? `switch "Tell the app" off at ${told.at} first, or leave it as it is`
		: `end the telling first (sudo neo app-login public ${told.at} tell off), or leave it as it is`;
