import { randomBytes } from "node:crypto";
import {
	GatewayRoute,
	NeoError,
	ownerRefOf,
	ownerSlotOf,
	type RouteAccess,
	type RouteAuth,
	type RouteOwner,
	RouteUpstream,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import {
	closeOpenings,
	endLeaves,
	ensureClient,
	forgetPortsWord,
	nameClient,
	renewClient,
} from "../app-login/clients.js";
import { GUESTS_GET_IN, guestsWithAccess } from "../app-login/guest-access.js";
import type { Db } from "../db/open.js";
import { appGrant, gatewayRoute, stackExposure } from "../db/schema.js";

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function newId(): string {
	const bytes = randomBytes(12);
	return Array.from(bytes, (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join("");
}

function ownerOfRow(row: typeof gatewayRoute.$inferSelect): RouteOwner {
	switch (row.ownerKind) {
		case "panel":
			return { kind: "panel" };
		case "machine":
			return row.ownerSlot === ""
				? { kind: "machine", uuid: row.ownerRef }
				: { kind: "machine", uuid: row.ownerRef, slot: row.ownerSlot };
		case "app":
			return { kind: "app", id: row.ownerRef };
		case "vscode":
			return { kind: "vscode", id: row.ownerRef };
		default:
			return row.ownerSlot === ""
				? { kind: "stack", id: row.ownerRef }
				: { kind: "stack", id: row.ownerRef, slot: row.ownerSlot };
	}
}

/**
 * Who holds a label: a gateway route, a stack's internal name (a `stack_exposure` row; its owner has the row id as slot), or
 * neod itself (`reserveLabel`).
 */
export interface LabelHolder {
	source: "route" | "name" | "reserved";
	owner: RouteOwner;
}

/** The labels neod serves itself while a feature runs, per database. */
const reserved = new WeakMap<Db, Set<string>>();

/** From now on no new address takes `label`: neod answers under it itself. */
export function reserveLabel(db: Db, label: string): void {
	const labels = reserved.get(db) ?? new Set<string>();
	labels.add(label);
	reserved.set(db, labels);
}

/**
 * Everything that holds a label, internal names first. A name holds its label while it has no route yet, or is switched off,
 * so a label is not free just because no route has it. The one query behind every check that reserves a label (a route put,
 * the wizard's default label, adding or renaming an internal name).
 */
export function labelHolders(db: Db, label: string): LabelHolder[] {
	const names = db
		.select()
		.from(stackExposure)
		.where(eq(stackExposure.label, label))
		.all()
		.map(
			(r): LabelHolder => ({
				source: "name",
				owner: { kind: "stack", id: r.stackId, slot: r.id },
			}),
		);
	const routes = db
		.select()
		.from(gatewayRoute)
		.where(eq(gatewayRoute.label, label))
		.all()
		.map((r): LabelHolder => ({ source: "route", owner: ownerOfRow(r) }));
	// an owner no route can have: it matches nobody
	const own: LabelHolder[] = reserved.get(db)?.has(label)
		? [{ source: "reserved", owner: { kind: "app", id: "neod-sign-in" } }]
		: [];
	return [...names, ...routes, ...own];
}

/** Whether two owners are the same route owner (kind, ref and slot). */
export function sameOwner(a: RouteOwner, b: RouteOwner): boolean {
	return (
		a.kind === b.kind &&
		ownerRefOf(a) === ownerRefOf(b) &&
		ownerSlotOf(a) === ownerSlotOf(b)
	);
}

function rowToRoute(row: typeof gatewayRoute.$inferSelect): GatewayRoute {
	// Parsed again on the way out: a row that no longer validates is never handed to the configuration builder.
	return GatewayRoute.parse({
		id: row.id,
		label: row.label,
		listener: row.listener,
		owner: ownerOfRow(row),
		upstream: row.upstream,
		access: row.access,
		auth: row.auth,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	});
}

/**
 * An address that asks for sign-in with neod (`login`) is not taken off it by the way: not by a dialog that knows only open
 * and desktop-only, not by a rename, not by a deploy. It takes a call that says it may open the address (`widen`, after the
 * password step).
 */
export function assertStaysProtected(
	stored: string,
	wanted: RouteAuth | undefined,
): void {
	if (stored === "login" && wanted !== undefined && wanted !== "login")
		throw new NeoError(
			"INVALID",
			"This address asks for sign-in with neod, so it is not changed from here: that could open it. Reload neod and change it under Sign-in, which is there while the feature app-login is on, or on the server `sudo neo gateway route-auth <label> none` opens it.",
		);
}

/** Whether guests who were given a desktop-only address get in by this switch. */
const letsGuestsIn = (
	db: Db,
	owner: RouteOwner,
	stored: string | undefined,
	wanted: RouteAuth | undefined,
) => stored === "neo" && wanted === "login" && guestsWithAccess(db, owner) > 0;

/**
 * A desktop-only address that guests were given does not take a sign-in by the way either: that would let them in. The
 * store's own guard, for a call that asked nobody.
 */
export function assertNoGuestsLetIn(
	db: Db,
	owner: RouteOwner,
	stored: string,
	wanted: RouteAuth | undefined,
): void {
	if (letsGuestsIn(db, owner, stored, wanted))
		throw new NeoError(
			"INVALID",
			`Not done from here: ${GUESTS_GET_IN}. Reload neod and change it under Sign-in, which is there while the feature app-login is on; without it, \`sudo neo app-login guest take\` takes their access on the server.`,
		);
}

/** The same as an opening, for a call that says it and asks for the password; null: nobody new gets in. */
export function guestsOpening(
	db: Db,
	route: Pick<GatewayRoute, "owner" | "label">,
	stored: string | undefined,
	wanted: RouteAuth | undefined,
): Opening | null {
	if (!letsGuestsIn(db, route.owner, stored, wanted)) return null;
	return {
		what: `With the sign-in of ${route.label}, ${GUESTS_GET_IN}`,
		label: route.label,
		instead: "leave it in the neod desktop only",
	};
}

/** Several openings of one change as one: a refusal names all of them, and one password covers them. */
export const together = (
	openings: readonly [Opening, ...Opening[]],
): Opening => ({
	...openings[0],
	what: openings.map((opening) => opening.what).join(". "),
});

/** A call that would open, beside it, what an address asks sign-in for. */
export interface Opening {
	/** What the call would do. */
	what: string;
	/** The label of the protected address. */
	label: string;
	/** What to do instead where the call cannot carry the password step; default: `openFirst(label)`. */
	instead?: string;
	/** The same for a refusal that was given no step to ask, where `openFirst(label)` would not be the way. */
	refusal?: string;
}

/** The owner's password step for such a call: it throws when the call may not go on. */
export type AllowOpening = (opening: Opening) => void;

/** The way that works where a call cannot carry the password step; the panel has its page only with app-login on. */
export const openFirst = (label: string) =>
	`open ${label} itself first under its Sign-in settings (there while the feature app-login is on), or with \`sudo neo gateway route-auth ${label} none\` on the server`;

/** One password covers every opening of one change: a confirmation counts once, so it is asked for once. */
export function askedOnce(allow?: AllowOpening): AllowOpening | undefined {
	if (!allow) return undefined;
	let asked = false;
	return (opening) => {
		if (asked) return;
		allow(opening);
		asked = true;
	};
}

/** Throws unless there is nothing to open or the call may. Without `allow` a call may not. */
export function assertOpeningAllowed(
	opening: Opening | null,
	allow?: AllowOpening,
): void {
	if (!opening) return;
	if (!allow)
		throw new NeoError(
			"INVALID",
			`${opening.what}. That is not done from here: ${opening.refusal ?? openFirst(opening.label)}.`,
		);
	allow(opening);
}

/**
 * The `login` address, other than `self`'s own, that protects what an address to `upstream` would reach: a machine or a
 * stack's service as a whole, a custom app its one address.
 */
export function protectedBy(
	routes: readonly GatewayRoute[],
	self: RouteOwner,
	upstream: RouteUpstream,
): GatewayRoute | undefined {
	return routes.find((r) => {
		if (r.auth !== "login" || sameOwner(r.owner, self)) return false;
		if (
			r.owner.kind === "machine" &&
			self.kind === "machine" &&
			r.owner.uuid === self.uuid
		)
			return true;
		if (!("host" in r.upstream) || !("host" in upstream)) return false;
		return (
			r.upstream.host === upstream.host &&
			(r.owner.kind !== "app" || r.upstream.port === upstream.port)
		);
	});
}

/** Where an upstream leads. */
const placeOf = (upstream: RouteUpstream) =>
	"host" in upstream
		? `${upstream.scheme}://${upstream.host}:${upstream.port}`
		: upstream.path;

/** The `gateway_route` table: one route per owner and slot, one owner and slot per label. */
export class RouteStore {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	list(): GatewayRoute[] {
		const out: GatewayRoute[] = [];
		for (const row of this.db.select().from(gatewayRoute).all()) {
			try {
				out.push(rowToRoute(row));
			} catch {
				// a row that does not validate is skipped, not served
			}
		}
		return out.sort((a, b) => a.label.localeCompare(b.label));
	}

	byId(id: string): GatewayRoute | undefined {
		return this.list().find((r) => r.id === id);
	}

	/** The route of exactly this owner and slot (no slot is the slot `""`). */
	byOwner(owner: RouteOwner): GatewayRoute | undefined {
		const ref = ownerRefOf(owner);
		const slot = ownerSlotOf(owner);
		return this.list().find(
			(r) =>
				r.owner.kind === owner.kind &&
				ownerRefOf(r.owner) === ref &&
				ownerSlotOf(r.owner) === slot,
		);
	}

	/** Every route of one owner, whatever its slot, sorted by label. */
	allOf(kind: RouteOwner["kind"], ref: string): GatewayRoute[] {
		return this.list().filter(
			(r) => r.owner.kind === kind && ownerRefOf(r.owner) === ref,
		);
	}

	/**
	 * Upserts by owner and slot. CONFLICT when the label belongs to another owner or to another slot of this owner. `auth`
	 * omitted keeps the route's choice (`none` for a new route): a caller that only moves the upstream can never widen an
	 * `auth: "neo"` route.
	 */
	put(input: {
		owner: RouteOwner;
		label: string;
		upstream: RouteUpstream;
		access: RouteAccess;
		auth?: RouteAuth;
		/** The caller knows that the address leads to something else now (a custom app given another origin). */
		elsewhere?: boolean;
		/** A sign-in that lets guests in was asked about by the caller. */
		guestsAsked?: boolean;
	}): GatewayRoute {
		// one transaction: a new id for the passes of an address is never there without what it is for
		return this.db.$client.transaction(() => this.#put(input))();
	}

	#put(input: Parameters<RouteStore["put"]>[0]): GatewayRoute {
		const ref = ownerRefOf(input.owner);
		const slot = ownerSlotOf(input.owner);
		const taken = this.db
			.select()
			.from(gatewayRoute)
			.where(eq(gatewayRoute.label, input.label))
			.get();
		if (
			taken &&
			!(
				taken.ownerKind === input.owner.kind &&
				taken.ownerRef === ref &&
				taken.ownerSlot === slot
			)
		)
			throw new NeoError(
				"CONFLICT",
				`The name ${input.label} is already in use`,
			);
		const now = this.clock();
		// The route of a VS Code server is desktop-only, whatever the caller says or the stored row held.
		const wanted: RouteAuth | undefined =
			input.owner.kind === "vscode" ? "neo" : input.auth;
		const existing = this.db
			.select()
			.from(gatewayRoute)
			.where(
				and(
					eq(gatewayRoute.ownerKind, input.owner.kind),
					eq(gatewayRoute.ownerRef, ref),
					eq(gatewayRoute.ownerSlot, slot),
				),
			)
			.get();
		if (existing) {
			assertStaysProtected(existing.auth, wanted);
			if (!input.guestsAsked)
				assertNoGuestsLetIn(this.db, input.owner, existing.auth, wanted);
			const auth = wanted ?? existing.auth;
			const was = RouteUpstream.safeParse(existing.upstream);
			if (!was.success || placeOf(was.data) !== placeOf(input.upstream))
				forgetPortsWord(this.db, input.owner.kind, ref, slot);
			// A machine that only got another address is the same app; on another port it is another one. A stack's
			// upstream is its container's address, so its moves are seen where its names are changed.
			const otherPort =
				input.owner.kind === "machine" &&
				(!was.success ||
					!("port" in was.data) ||
					!("port" in input.upstream) ||
					was.data.port !== input.upstream.port);
			if (input.elsewhere || otherPort)
				renewClient(this.db, input.owner.kind, ref, slot, this.clock);
			if (existing.label !== input.label)
				nameClient(this.db, input.owner, input.label);
			this.db
				.update(gatewayRoute)
				.set({
					label: input.label,
					upstream: input.upstream,
					access: input.access,
					auth,
					updatedAt: now,
				})
				.where(eq(gatewayRoute.id, existing.id))
				.run();
			this.#follow(input.owner, input.label, auth, existing.id);
			return rowToRoute({
				...existing,
				label: input.label,
				upstream: input.upstream,
				access: input.access,
				auth,
				updatedAt: now,
			});
		}
		const row = {
			id: newId(),
			label: input.label,
			ownerKind: input.owner.kind,
			ownerRef: ref,
			ownerSlot: slot,
			listener: "internal" as const,
			upstream: input.upstream,
			access: input.access,
			auth: wanted ?? ("none" as const),
			createdAt: now,
			updatedAt: now,
		};
		this.db.insert(gatewayRoute).values(row).run();
		// rules kept from an address this owner had before are called by the new one's name
		nameClient(this.db, input.owner, input.label);
		this.#follow(input.owner, input.label, row.auth, row.id);
		return rowToRoute(row);
	}

	/** What goes with who may open a route: the rules of sign-in are there for `login`, and nothing they opened outlives it. */
	#follow(owner: RouteOwner, label: string, auth: RouteAuth, routeId: string) {
		if (auth === "login") {
			ensureClient(this.db, this.clock(), owner, label);
			return;
		}
		closeOpenings(this.db, this.clock(), owner);
		endLeaves(
			this.db,
			this.clock(),
			owner.kind,
			ownerRefOf(owner),
			ownerSlotOf(owner),
		);
		// each value of `auth` keeps the grants it asks for, and no other
		this.db
			.delete(appGrant)
			.where(
				auth === "none"
					? eq(appGrant.routeId, routeId)
					: and(eq(appGrant.routeId, routeId), eq(appGrant.kind, "login")),
			)
			.run();
	}

	/**
	 * Changes only who may open a route. NOT_FOUND when there is no such route. `widen`: the caller may take it off `login`.
	 * `guestsAsked`: a sign-in that lets guests in was asked about.
	 */
	setAuth(
		id: string,
		auth: RouteAuth,
		options: { widen?: boolean; guestsAsked?: boolean } = {},
	): GatewayRoute {
		// one transaction: what the old value opened is never left behind by a change that was made
		return this.db.$client.transaction(() =>
			this.#setAuth(id, auth, options),
		)();
	}

	#setAuth(
		id: string,
		auth: RouteAuth,
		{
			widen = false,
			guestsAsked = false,
		}: { widen?: boolean; guestsAsked?: boolean },
	): GatewayRoute {
		const existing = this.db
			.select()
			.from(gatewayRoute)
			.where(eq(gatewayRoute.id, id))
			.get();
		if (!existing) throw new NeoError("NOT_FOUND", "No such route");
		if (existing.ownerKind === "vscode" && auth !== "neo")
			throw new NeoError(
				"INVALID",
				"The VS Code server is only reachable through the neod desktop; that cannot be changed",
			);
		if (!widen) {
			assertStaysProtected(existing.auth, auth);
			if (!guestsAsked)
				assertNoGuestsLetIn(this.db, ownerOfRow(existing), existing.auth, auth);
		}
		const updatedAt = this.clock();
		this.db
			.update(gatewayRoute)
			.set({ auth, updatedAt })
			.where(eq(gatewayRoute.id, id))
			.run();
		const route = rowToRoute({ ...existing, auth, updatedAt });
		this.#follow(route.owner, route.label, auth, id);
		return route;
	}

	/** Removes exactly the route of this owner and slot (no slot is the slot `""`). */
	remove(owner: RouteOwner): boolean {
		return this.db.$client.transaction(() => this.#remove(owner))();
	}

	#remove(owner: RouteOwner): boolean {
		endLeaves(
			this.db,
			this.clock(),
			owner.kind,
			ownerRefOf(owner),
			ownerSlotOf(owner),
		);
		forgetPortsWord(this.db, owner.kind, ownerRefOf(owner), ownerSlotOf(owner));
		// What comes under this owner next is another address. A stack's route also goes while its name is switched off.
		if (owner.kind === "machine" || owner.kind === "app")
			renewClient(
				this.db,
				owner.kind,
				ownerRefOf(owner),
				ownerSlotOf(owner),
				this.clock,
			);
		const result = this.db
			.delete(gatewayRoute)
			.where(
				and(
					eq(gatewayRoute.ownerKind, owner.kind),
					eq(gatewayRoute.ownerRef, ownerRefOf(owner)),
					eq(gatewayRoute.ownerSlot, ownerSlotOf(owner)),
				),
			)
			.run();
		return result.changes > 0;
	}

	/** Removes every route of one owner, whatever its slot; returns how many. */
	removeAll(kind: RouteOwner["kind"], ref: string): number {
		return this.db.$client.transaction(() => this.#removeAll(kind, ref))();
	}

	#removeAll(kind: RouteOwner["kind"], ref: string): number {
		endLeaves(this.db, this.clock(), kind, ref);
		forgetPortsWord(this.db, kind, ref);
		if (kind === "machine")
			renewClient(this.db, kind, ref, undefined, this.clock);
		return this.db
			.delete(gatewayRoute)
			.where(
				and(eq(gatewayRoute.ownerKind, kind), eq(gatewayRoute.ownerRef, ref)),
			)
			.run().changes;
	}
}
