import { NeoError } from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";

// The activity log of the Disk app's calls.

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

/** The audit row of a refused call: `<action>.refused` with the reason. */
export const auditRefused = (
	ctx: Context,
	action: string,
	target: string,
	detail: Record<string, unknown>,
	error: unknown,
) =>
	audit(ctx, `${action}.refused`, target, {
		...detail,
		reason: error instanceof NeoError ? error.message : "failed",
	});

/** Runs a drive operation and writes the audit row: `<action>` when it worked, `<action>.refused` with the reason when it did not. */
export async function audited<T>(
	ctx: Context,
	action: string,
	target: string,
	detail: Record<string, unknown> | undefined,
	run: () => T | Promise<T>,
): Promise<T> {
	try {
		const result = await run();
		audit(ctx, action, target, detail);
		return result;
	} catch (error) {
		auditRefused(ctx, action, target, detail ?? {}, error);
		throw error;
	}
}
