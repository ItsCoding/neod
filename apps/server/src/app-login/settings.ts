import {
	DEFAULT_LOGIN_POLICY,
	type GatewayRoute,
	type LoginPolicy,
	NeoError,
	type RouteAuth,
	type RouteOwner,
	type SignInSet,
	type SignInSettings,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { otherNeodsOf } from "../gateway/other-neod.js";
import { saveClient, storedClient } from "./clients.js";
import { GUESTS_GET_IN, guestsWithAccess } from "./guest-access.js";
import { directPorts } from "./ports.js";
import { publicForAnyone } from "./public-rules.js";

// What an address's sign-in may be set to, and what a change opens.

/** Who gets in: the value of the address and, with `login`, the rules of its sign-in. */
export interface Reach {
	auth: RouteAuth;
	policy: LoginPolicy | null;
}

/** Whether the rules `open` already let `path` through. */
const covered = (path: string, open: readonly string[]) =>
	open.some(
		(rule) =>
			rule === path ||
			(rule.endsWith("/*") && path.startsWith(rule.slice(0, -1))),
	);

/** In which ways `after` lets more in than `before`; empty: in none. */
export function openings(before: Reach, after: Reach): string[] {
	if (after.auth === "none")
		return before.auth === "none"
			? []
			: ["anyone who reaches the address gets in without a sign-in"];
	// an open address cannot be opened more
	if (before.auth === "none") return [];
	if (after.auth === "neo")
		return before.auth === "login"
			? ["the neod desktop is enough, without the rules of this sign-in"]
			: [];
	const was =
		before.auth === "login"
			? (before.policy ?? DEFAULT_LOGIN_POLICY)
			: DEFAULT_LOGIN_POLICY;
	const will = after.policy ?? DEFAULT_LOGIN_POLICY;
	const found: string[] = [];
	if (was.require === "passkey" && will.require === "session")
		found.push("a passkey is no longer asked for");
	if (will.skipLan && !was.skipLan)
		found.push("visitors from the home network get in without a sign-in");
	const paths = will.openPaths.filter((p) => !covered(p, was.openPaths));
	if (paths.length > 0)
		found.push(`these paths get in without a sign-in: ${paths.join(", ")}`);
	return found;
}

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
}

/** Checks a change before anything is written. Throws NeoError INVALID for what is not taken at all. */
export function planSignIn(
	db: Db,
	route: GatewayRoute,
	input: SignInSet,
): SignInPlan {
	const stored = storedClient(db, route.owner);
	const before: Reach = { auth: route.auth, policy: stored?.policy ?? null };
	if (input.auth !== "login")
		return {
			openings: openings(before, { auth: input.auth, policy: null }),
			policy: null,
		};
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
	if (route.auth === "neo" && guestsWithAccess(db, route.owner) > 0)
		found.push(GUESTS_GET_IN);
	// the other order of "no public address for anyone beside a sign-in" (`public-rules.ts`): the address was there first
	const open = route.auth === "login" ? null : publicForAnyone(db, route);
	if (open)
		found.push(
			`the public address ${open} lets anyone in without this sign-in`,
		);
	return { openings: found, policy };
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
