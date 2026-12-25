import { createHash } from "node:crypto";
import type { GatewayRoute, RouteUpstream } from "@neo/shared";

/** The header by which a loaded route says, on every question to neod, what it was built for. */
export const LEADS_TO_HEADER = "X-Neo-Leads-To";

/**
 * What a route says of itself: the id the passes of its address are made for, and a digest of all that decides where its
 * requests end up (everything of the upstream, whether the route is built for a sign-in or for the neod desktop only, and
 * the name of another neod the address is marked with, as stored).
 * Caddy's configuration is written with it and every question is compared with it, so a route that was built for something
 * else lets nobody in, whatever neod believes Caddy has loaded.
 */
export function leadsTo(
	audience: string,
	route: Pick<GatewayRoute, "upstream" | "auth">,
	neod?: string,
): string {
	const { upstream } = route;
	const built = JSON.stringify([
		route.auth === "login",
		JSON.stringify(upstream, Object.keys(upstream).sort()),
		// nothing for an address that is not marked: what it was built for is as before
		...(neod === undefined ? [] : [neod]),
	]);
	return `${audience}.${createHash("sha256").update(built).digest("hex").slice(0, 32)}`;
}

/** The same for a public name's route on the tunnel. */
export const publicLeadsTo = (
	audience: string,
	upstream: RouteUpstream,
): string => leadsTo(audience, { upstream, auth: "login" });
