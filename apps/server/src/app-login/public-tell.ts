import { randomBytes } from "node:crypto";
import {
	AccessPolicy,
	DEFAULT_LOGIN_POLICY,
	NeoError,
	type RouteOwner,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import type { publicHostname } from "../db/schema.js";
import { publicName, targetOf } from "./public-names.js";
import type { PublicState } from "./public-rules.js";
import { type Held, identityHeld } from "./settings.js";

// "Tell the app who signed in" at a public name: what may be switched on, what keeps a told name from being opened, and
// when its passes get a new id. The callers write `app_public` with what comes back.

const newAudience = () => randomBytes(16).toString("hex");

const ownerOf = (name: PublicState): RouteOwner =>
	name.kind === "stack"
		? { kind: "stack", id: name.stackId ?? "" }
		: { kind: "machine", uuid: name.machineId ?? "" };

/** `confirmed`: the owner has said that nothing but neod reaches this name's target. */
const heldFor = (db: Db, name: PublicState, confirmed: boolean): Held | null =>
	identityHeld(db, ownerOf(name), {
		policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
		portsConfirmed: confirmed,
	});

const targetOfState = (name: PublicState) =>
	targetOf({ ...name, id: name.id ?? "" });

/** Why a told name is not opened now; null: nothing stands against it. */
export function heldOf(db: Db, name: PublicState): Held | null {
	const kept = publicName(db, name.id ?? "");
	return heldFor(db, name, kept.confirmedTarget === targetOfState(name));
}

/** A stored public name as the rules judge it. */
export function stateOfRow(
	db: Db,
	row: typeof publicHostname.$inferSelect,
): PublicState {
	return {
		id: row.id,
		kind: row.kind === "machine" ? "machine" : "stack",
		stackId: row.stackId,
		machineId: row.machineId,
		service: row.service,
		port: row.port,
		host: row.machineHost,
		hostname: row.hostname,
		// (a stored value neod cannot read counts as the closed kind)
		mode: AccessPolicy.safeParse(row.access).data?.mode ?? "access",
		enabled: row.enabled,
		tellApp: publicName(db, row.id).tellApp,
	};
}

/** What a view of a public name adds where its app is told who signed in; nothing otherwise. */
export function toldFields(
	db: Db,
	row: typeof publicHostname.$inferSelect,
): { tellApp?: true; held?: Held["reason"] } {
	const state = stateOfRow(db, row);
	if (!state.tellApp) return {};
	const held = heldOf(db, state);
	return { tellApp: true, ...(held ? { held: held.reason } : {}) };
}

/**
 * The values of `app_public` for "Tell the app" switched on or off. On: throws NeoError INVALID where the app could be told
 * who signed in past neod too, or where neod cannot see that and the owner has not said (`confirmNoOtherWay`).
 */
export function planTellApp(
	db: Db,
	name: PublicState,
	on: boolean,
	confirmNoOtherWay: boolean,
) {
	const kept = publicName(db, name.id ?? "");
	if (!on) return { tellApp: false };
	if (name.mode !== "access")
		throw new NeoError(
			"INVALID",
			"Only a name behind Cloudflare Access can tell the app who signed in",
		);
	const target = targetOfState(name);
	const confirmed = confirmNoOtherWay || kept.confirmedTarget === target;
	const held = heldFor(db, name, confirmed);
	if (held?.reason === "direct-port")
		throw new NeoError(
			"INVALID",
			`${name.hostname} leads to an app with a direct port (${held.ports.join(", ")}). Anyone on your network can send it the headers neod would send. Remove the direct port first.`,
		);
	if (held)
		throw new NeoError(
			"INVALID",
			`neod cannot see what else reaches ${name.hostname}. Whoever reaches the app past neod can claim to be anyone: confirm that only neod reaches it.`,
		);
	return {
		tellApp: true,
		passAudience: kept.passAudience ?? newAudience(),
		...(confirmNoOtherWay ? { confirmedTarget: target } : {}),
	};
}

/**
 * The new id for the passes of a name that a change points at another service or port; null: it keeps the one it has (or
 * never had one). The rule of the addresses at home (`renewClient`).
 */
export function renewedAudience(
	db: Db,
	before: PublicState,
	after: PublicState,
): string | null {
	if (before.service === after.service && before.port === after.port)
		return null;
	return publicName(db, before.id ?? "").passAudience === null
		? null
		: newAudience();
}
