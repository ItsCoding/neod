import { type BoxId, type HostPowerAction, NeoError } from "@neo/shared";
import { levelsOn } from "../../access/enforce.js";
import { auditActor, writeAudit } from "../../auth/audit.js";
import type { Context } from "../../context.js";
import type { PowerWho } from "../../hostops/power.js";
import type { HostOps } from "../../hostops/wire.js";
import { authedProcedure, requirePanelSession } from "../../trpc.js";

/**
 * Settings > Power & services and Logs: the owner's browser only, for looking too. A restart, the log of the system and the list of who
 * did what are not for an API token and not for the Assistant.
 */
export const ownerProcedure = authedProcedure.use(({ ctx, next }) => {
	requirePanelSession(ctx);
	return next();
});

export function opsOf(ctx: Pick<Context, "services">): HostOps {
	const ops = ctx.services?.ops;
	if (!ops)
		throw new NeoError("UNAVAILABLE", "This is not available on this host");
	return ops;
}

/** Who asks, from where, and what that network may be told. */
export function whoOf(ctx: Context): PowerWho {
	return {
		network: ctx.network,
		address: ctx.ip,
		sees: (app) => {
			const level = levelsOn(ctx.deps.db, ctx.network)[app];
			return level === "view" || level === "full";
		},
		audit: (action, target, detail, box) =>
			audit(ctx, action, target, detail, box),
	};
}

export function audit(
	ctx: Context,
	action: string,
	target: string,
	detail: Record<string, unknown> = {},
	box: BoxId = "local",
): void {
	const actor = auditActor(ctx);
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...actor,
		action,
		target,
		ip: ctx.ip,
		box,
		detail: { ...actor.detail, ...detail },
	});
}

/**
 * For the older ways to restart or switch off a computer (Settings > Updates and > Boxes): refused for the same reasons as in Settings >
 * Power & services, before a confirmation is used up, and told to it, so that nobody is alarmed by the silence that follows.
 */
export const powerFree = async (
	ctx: Context,
	box: BoxId,
	action: HostPowerAction,
): Promise<void> => {
	await ctx.services?.ops?.power.checkDirect(box, action, whoOf(ctx));
};
export const orderPower = (
	ctx: Context,
	box: BoxId,
	action: HostPowerAction,
	order: () => Promise<void>,
): Promise<void> => {
	const power = ctx.services?.ops?.power;
	return power ? power.direct(box, action, whoOf(ctx), order) : order();
};
