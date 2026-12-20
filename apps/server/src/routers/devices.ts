import { NeoError } from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import { authedProcedure, router } from "../trpc.js";

// Settings > Security > Devices: the browsers the owner approved. Never for an API token: a token must not end the device the owner
// signed in with, or rename it.
const panelOnly = authedProcedure.use(({ ctx, next }) => {
	if (ctx.session.tokenId !== undefined || ctx.apiToken !== undefined)
		throw new NeoError("FORBIDDEN", "Devices are managed in the panel.");
	return next();
});

const DeviceId = z.string().min(1).max(64);

export const devicesRouter = router({
	/** Every known device (revoked ones too), the one this session belongs to, and whether the NUC has a power button to read. */
	list: panelOnly.query(({ ctx }) => ({
		devices: ctx.deps.auth.devices.list(),
		thisDevice: ctx.session.deviceId,
		powerButton: ctx.deps.powerButton?.() ?? false,
	})),

	rename: panelOnly
		.input(z.strictObject({ id: DeviceId, name: z.string().min(1).max(200) }))
		.mutation(({ ctx, input }) => {
			const renamed = ctx.deps.auth.devices.rename(input.id, input.name);
			if (!renamed) throw new NeoError("NOT_FOUND", "No such device.");
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "device.renamed",
				target: input.id,
				ip: ctx.ip,
			});
			return renamed;
		}),

	/** Ends the device and every session it holds, this one included when it is this device's. */
	revoke: panelOnly
		.input(z.strictObject({ id: DeviceId }))
		.mutation(({ ctx, input }) => {
			const revoked = ctx.deps.auth.devices.revoke(input.id, {
				...(auditActor(ctx).actor !== undefined && {
					actor: auditActor(ctx).actor as string,
				}),
				ip: ctx.ip,
			});
			if (!revoked) throw new NeoError("NOT_FOUND", "No such device.");
			return revoked;
		}),
});
