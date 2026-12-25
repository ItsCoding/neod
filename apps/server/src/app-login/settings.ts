import {
	DEFAULT_LOGIN_POLICY,
	type GatewayRoute,
	type LoginPolicy,
	NeoError,
	openings,
	type Reach,
	type RouteOwner,
	type SignInSet,
	type SignInSettings,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { otherNeodsOf } from "../gateway/other-neod.js";
import { saveClient, storedClient } from "./clients.js";
import { assertGuests, GUESTS_GET_IN, guestsOf } from "./guest-access.js";
import { directPorts } from "./ports.js";
import {
	besideSentence,
	publicForAnyone,
	staysSentence,
	toldBesideAnyone,
} from "./public-rules.js";
import {
	assertNoGuestLeftNameless,
	homePlace,
	toldAt,
	toldSentence,
} from "./told.js";

// What an address's sign-in may be set to, and what a change opens.

/** Why an app that should be told who signed in is not: null when nothing stands against telling it. */
export type Held =
	{ reason: "direct-port"; ports: number[] } | { reason: "unconfirmed" };

export function identityHeld(
	db: Db,
	owner: RouteOwner,
	client: { policy: LoginPolicy; portsConfirmed: boolean },
): Held | null {
	if (!client.policy.tellApp) return null;
	const found = directPorts(db, owner);
	if (!found.seen)
		return client.portsConfirmed ? null : { reason: "unconfirmed" };
	return found.ports.length > 0
		? { reason: "direct-port", ports: found.ports }
		: null;
}

export function signInSettings(db: Db, route: GatewayRoute): SignInSettings {
	const stored = storedClient(db, route.owner);
	const found = directPorts(db, route.owner);
	const login = route.auth === "login";
	const policy = login ? (stored?.policy ?? null) : null;
	const held =
		policy && stored
			? identityHeld(db, route.owner, {
					policy,
					portsConfirmed: stored.portsConfirmed,
				})
			: null;
	return {
		id: route.id,
		label: route.label,
		auth: route.auth,
		policy,
		ports: { seen: found.seen, direct: found.seen ? found.ports : [] },
		portsConfirmed: stored?.portsConfirmed ?? false,
		identity: !policy?.tellApp ? "off" : held ? `held-${held.reason}` : "told",
	};
}

export interface SignInPlan {
	/** What the change opens; each needs saying (`widen`) and the password. */
	openings: string[];
	/** The rules to store; null: the address does not become or stay `login`. */
	policy: LoginPolicy | null;
	/** The guests to give the address, and those to take it from; both empty where the change names none. */
	give: string[];
	take: string[];
	/** Set where nothing is opened and a public name for anyone only stays: then this is the question, not `openings`. */
	onlyStays?: string;
}

/**
 * Checks a change before anything is written. Throws NeoError INVALID for what is not taken at all, NOT_FOUND for a guest
 * who is not there.
 */
export function planSignIn(
	db: Db,
	route: GatewayRoute,
	input: SignInSet,
	/** The addresses of the gateway: another one may tell the same app who is there. */
	routes: readonly GatewayRoute[],
): SignInPlan {
	const had = guestsOf(db, route.owner);
	const wanted = input.guests ? [...new Set(input.guests)] : had;
	if (input.guests) assertGuests(db, wanted);
	const give = wanted.filter((id) => !had.includes(id));
	const take = had.filter((id) => !wanted.includes(id));
	const more =
		give.length === 0
			? []
			: give.length === 1
				? ["1 more guest gets in"]
				: [`${give.length} more guests get in`];
	const stored = storedClient(db, route.owner);
	const before: Reach = { auth: route.auth, policy: stored?.policy ?? null };
	// named wherever something is opened: whoever reads the step sees that this name stays open to anyone
	const open = publicForAnyone(db, route);
	const stays = open && besideSentence(open, route);
	// beside an address or a name that tells the app: said when this one is opened to others and tells nobody
	const nameless = (tells: boolean): string[] => {
		if (tells || input.auth === "neo") return [];
		// desktop-only or open, this is where it begins to let others in; a guest does not need that to be said again
		const opensToAnyone = input.auth === "none" && route.auth !== "none";
		if (route.auth !== "neo" && give.length === 0 && !opensToAnyone) return [];
		const told = toldAt(db, routes, homePlace(db, route), {
			owner: route.owner,
		});
		return told ? [toldSentence(told, route.label)] : [];
	};
	if (input.auth !== "login") {
		const opened = [
			...openings(before, { auth: input.auth, policy: null }),
			...more,
			...nameless(false),
		];
		if (stays && opened.length > 0) opened.push(stays);
		return {
			openings: opened,
			policy: null,
			give,
			take,
		};
	}
	const policy = input.policy ?? stored?.policy ?? DEFAULT_LOGIN_POLICY;
	// Another neod is told no name (`gateway/other-neod.ts`): switching this on would say it is.
	if (
		policy.tellApp &&
		!stored?.policy.tellApp &&
		otherNeodsOf(db, [route]).size > 0
	)
		throw new NeoError(
			"INVALID",
			`${route.label} is marked as another neod, which is told no name. Leave "Tell the app" off, or unmark it on the server: sudo neo gateway other-neod ${route.label} off`,
		);
	if (policy.tellApp) {
		// an address that is held for a word about its ports does not tell yet: the word is what begins it
		const tellsNow =
			route.auth === "login" &&
			stored?.policy.tellApp === true &&
			!identityHeld(db, route.owner, stored);
		if (!tellsNow)
			assertNoGuestLeftNameless(db, routes, homePlace(db, route), route);
		// as at a public name: no public address for anyone stands beside an app that is told a name
		if (open?.samePort && !tellsNow)
			throw new NeoError("INVALID", toldBesideAnyone(open.host));
		const found = directPorts(db, route.owner);
		if (found.seen && found.ports.length > 0)
			throw new NeoError(
				"INVALID",
				`${route.label} also has a direct port (${found.ports.join(", ")}). Anyone on your network can send Remote-User there. Remove the direct port first, or do not tell the app who signed in.`,
			);
		if (!found.seen && !stored?.portsConfirmed && !input.confirmUnknown)
			throw new NeoError(
				"INVALID",
				`neod cannot see which ports ${route.label} answers on. Whoever reaches it past neod can claim to be anyone. Send confirmUnknown: true if only neod's gateway reaches it.`,
			);
	}
	const found = openings(before, { auth: "login", policy });
	// a desktop-only address takes nobody but the owner; with a sign-in it takes whoever was given it
	if (route.auth === "neo" && had.length > take.length)
		found.push(GUESTS_GET_IN);
	found.push(...more, ...nameless(policy.tellApp));
	// the other order of "no public address for anyone beside a sign-in" (`public-rules.ts`): the address was there first
	// Taking a sign-in there is a question by itself; for an address that has one already it is only named.
	const onlyStays =
		open && route.auth !== "login" && found.length === 0
			? staysSentence(open, route)
			: undefined;
	if (stays && (route.auth !== "login" || found.length > 0)) found.push(stays);
	return {
		openings: found,
		policy,
		give,
		take,
		...(onlyStays && { onlyStays }),
	};
}

/** Stores the rules of a `login` address; the value of the address itself is the gateway's. */
export function storeSignIn(
	db: Db,
	now: number,
	route: GatewayRoute,
	policy: LoginPolicy,
	confirmUnknown: boolean,
): void {
	saveClient(db, now, route.owner, {
		name: storedClient(db, route.owner)?.name ?? route.label,
		policy,
		enabled: true,
		// a word about ports neod does see would hold for whatever it cannot see later
		...(confirmUnknown && !directPorts(db, route.owner).seen
			? { portsConfirmed: true }
			: {}),
	});
}
