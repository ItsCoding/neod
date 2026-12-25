import {
	type GatewayRoute,
	isUnixUpstream,
	ownerRefOf,
	ownerSlotOf,
	type RouteOwner,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { gatewayNeod } from "../db/schema.js";

// Another neod at an internal address of this gateway. An app never gets neod's cookies or `X-Neo-*` headers, so the other
// neod cannot be signed in to there. An address the owner marked by command lets those of the other neod through
// (caddy-config.ts); this gateway's own grant and sign-in cookies and every identity header still stop here. Whatever is
// not exactly a marked address over verified https is served like any other.

// a name of two labels or more whose last one starts with a letter, so never an IP address, and never a port
const HOST_NAME =
	/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Why `host` at this route is not another neod behind the gateway with the zone `zone`; null when it can be one. */
export function otherNeodProblem(
	route: Pick<GatewayRoute, "owner" | "upstream">,
	host: string,
	zone: string,
): string | null {
	if (route.owner.kind !== "app" && route.owner.kind !== "machine")
		return "Only the address of an app of your own or of a machine can lead to another neod.";
	const to = route.upstream;
	if (isUnixUpstream(to) || to.scheme !== "https" || to.tlsInsecure)
		return "The address has to reach the other neod over https with the certificate checked: its sign-in cookies go there.";
	if (!HOST_NAME.test(host))
		return "Give the name the other neod answers to, such as neo.lab2.example.com (lower case, no https:// and no port).";
	if (host === zone || host.endsWith(`.${zone}`))
		return `${host} is a name of this gateway, not of another neod.`;
	return null;
}

/** The rows of exactly this owner and slot; without `slot`, of every slot of the owner. */
const of = (kind: RouteOwner["kind"], ref: string, slot?: string) =>
	and(
		eq(gatewayNeod.ownerKind, kind),
		eq(gatewayNeod.ownerRef, ref),
		...(slot === undefined ? [] : [eq(gatewayNeod.ownerSlot, slot)]),
	);

export function markOtherNeod(
	db: Db,
	now: number,
	owner: RouteOwner,
	host: string,
): void {
	const row = {
		ownerKind: owner.kind,
		ownerRef: ownerRefOf(owner),
		ownerSlot: ownerSlotOf(owner),
		host,
		createdAt: now,
	};
	db.insert(gatewayNeod)
		.values(row)
		.onConflictDoUpdate({
			target: [
				gatewayNeod.ownerKind,
				gatewayNeod.ownerRef,
				gatewayNeod.ownerSlot,
			],
			set: { host, createdAt: now },
		})
		.run();
}

/** Takes the mark away; true when there was one. */
export function forgetOtherNeod(
	db: Db,
	kind: RouteOwner["kind"],
	ref: string,
	slot?: string,
): boolean {
	return (
		db
			.delete(gatewayNeod)
			.where(of(kind, ref, slot))
			.run().changes > 0
	);
}

/** The marked routes among `routes`: route id to the name the other neod answers to. */
export function otherNeodsOf(
	db: Db,
	routes: readonly GatewayRoute[],
): Map<string, string> {
	const marks = db.select().from(gatewayNeod).all();
	const out = new Map<string, string>();
	for (const route of routes) {
		const mark = marks.find(
			(m) =>
				m.ownerKind === route.owner.kind &&
				m.ownerRef === ownerRefOf(route.owner) &&
				m.ownerSlot === ownerSlotOf(route.owner),
		);
		if (mark) out.set(route.id, mark.host);
	}
	return out;
}
