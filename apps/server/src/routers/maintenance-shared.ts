import { NeoError } from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import type { Maintenance } from "../maintenance/wiring.js";
import { featureOn } from "./machines.js";

// What the Maintenance routers (VMs and upgrades in `maintenance.ts`, vulnerabilities in `vulns.ts`) share.

/** The Maintenance services, or UNAVAILABLE when the `updates` feature (which the app belongs to) is off. */
export function maintenanceOf(ctx: Context): Maintenance {
	featureOn(ctx, "updates");
	const service = ctx.services.maintenance;
	if (!service)
		throw new NeoError("UNAVAILABLE", "Maintenance is not available");
	return service;
}

export const audit = (
	ctx: Context,
	action: string,
	target: string,
	detail?: Record<string, unknown>,
) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
		...(detail ? { detail } : {}),
	});
