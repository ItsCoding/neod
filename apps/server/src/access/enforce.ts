import { mayApproveFrom, NeoError } from "@neo/shared";
import type { Db } from "../db/open.js";
import type { Mapped } from "./map.js";
import type { Network } from "./network.js";
import {
	APP_IDS,
	type AppId,
	decide,
	type Kind,
	type Level,
	readPolicy,
	refusalMessage,
} from "./policy.js";
import type { AccessService } from "./service.js";

/** The part of a request context the policy reads. */
export interface AccessCtx {
	network: Network;
	session: { id: string; tokenId?: string | undefined } | null;
	deps: { db: Db };
	services?: { access?: AccessService | undefined };
}

/** The level of every app on one network, from the stored policy. */
export function levelsOn(db: Db, network: Network): Record<AppId, Level> {
	const { levels } = readPolicy(db);
	const out = {} as Record<AppId, Level>;
	for (const app of APP_IDS) out[app] = levels[app][network];
	return out;
}

/**
 * Whether this request may have what an app's answer holds beyond looking (`reads.ts`, `trimmed`): the app is full on its
 * network. A network that is not known gets nothing of it.
 */
export const mayReadSecrets = (
	ctx: Pick<AccessCtx, "network" | "deps">,
	app: AppId,
): boolean => levelsOn(ctx.deps.db, ctx.network)?.[app] === "full";

/** `mayApproveFrom` for this request: its network and the level of Settings and system there. */
export const mayApproveHere = (ctx: Pick<AccessCtx, "network" | "deps">) =>
	mayApproveFrom(ctx.network, levelsOn(ctx.deps.db, ctx.network).settings);

/**
 * Throws FORBIDDEN with the policy's sentence unless this request may do `kind` on `apps` (one app, or several of which one
 * allowing is enough). A missing network on the context is a refusal, never a pass.
 */
export function checkAccess(
	ctx: AccessCtx,
	apps: Exclude<Mapped, "open">,
	kind: Kind,
): void {
	const list = typeof apps === "string" ? [apps] : [...apps];
	const first = list[0];
	if (first === undefined) throw new NeoError("FORBIDDEN", "Not available.");
	const network = ctx.network;
	if (network !== "lan" && network !== "tailscale" && network !== "internet")
		throw new NeoError("FORBIDDEN", "Not available.");
	const levels = readPolicy(ctx.deps.db).levels;
	let refusal: ReturnType<typeof decide> | undefined;
	let refusedApp: AppId = first;
	for (const app of list) {
		const decision = decide({ level: levels[app][network], kind });
		if (decision.ok) return;
		if (!refusal) {
			refusal = decision;
			refusedApp = app;
		}
	}
	if (refusal && !refusal.ok)
		throw new NeoError(
			"FORBIDDEN",
			refusalMessage(refusedApp, network, refusal.reason),
		);
	throw new NeoError("FORBIDDEN", "Not available.");
}
