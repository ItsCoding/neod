import {
	AutoUpdateDefaults,
	AutoUpdateItemsView,
	AutoUpdateItemView,
	AutoUpdateMountsView,
	AutoUpdateRunDetail,
	AutoUpdateRunView,
	MarkSeenInput,
	MountsInput,
	NeoError,
	ReleaseHoldInput,
	RunInput,
	RunsInput,
	SetDefaultsInput,
	SetItemInput,
	VmSudoCheckResult,
	VmSudoInfo,
	VmSudoInput,
} from "@neo/shared";
import { z } from "zod";
import { actorName } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";
import { featureOn } from "./machines.js";
import { Ok } from "./stub.js";

function serviceOf(ctx: Context) {
	featureOn(ctx, "updates");
	const service = ctx.services.autoUpdate;
	if (!service) throw new NeoError("UNAVAILABLE", "Auto-update is not enabled");
	return service;
}

/** Auto-update (Maintenance): the defaults, the items with their own settings, and the runs. Every write is audited by the service. */
export const autoUpdateRouter = router({
	defaults: authedProcedure
		.output(AutoUpdateDefaults)
		.query(({ ctx }) => serviceOf(ctx).defaults()),

	items: authedProcedure
		.output(AutoUpdateItemsView)
		.query(({ ctx }) => serviceOf(ctx).items()),

	runs: authedProcedure
		.input(RunsInput)
		.output(z.array(AutoUpdateRunView))
		.query(({ ctx, input }) => serviceOf(ctx).runs(input)),

	run: authedProcedure
		.input(RunInput)
		.output(AutoUpdateRunDetail)
		.query(({ ctx, input }) => serviceOf(ctx).run(input.runId)),

	/** What the pre-update backup of a stack item can cover (the mount picker of the drawer). */
	mounts: authedProcedure
		.input(MountsInput)
		.output(AutoUpdateMountsView)
		.query(async ({ ctx, input }) => {
			const item = serviceOf(ctx).itemRef(input.itemId);
			const backups = ctx.services.dockerBackups;
			if (!backups)
				return {
					backup: {
						ok: false as const,
						reason: "Docker backups are not enabled on this host",
					},
					mounts: [],
				};
			if (item.kind !== "stack") return { backup: backups.ready(), mounts: [] };
			return {
				backup: backups.ready(),
				// only what the schema names: the volumes behind an unnamed one are random names the browser has no use for
				mounts: (await backups.mountsOf(item.name)).map(
					({ id, label, backupable, inSelection }) => ({
						id,
						label,
						backupable,
						inSelection,
					}),
				),
			};
		}),

	/** The ssh account, the sudoers text to put in the VM, and what the last check said (the VM drawer's sudo card). */
	vmSudo: authedProcedure
		.input(VmSudoInput)
		.output(VmSudoInfo)
		.query(({ ctx, input }) => serviceOf(ctx).vmSudo(input.itemId)),

	/** Asks the VM whether sudo accepts the exact command lines. Runs nothing in the VM; stored and audited by the service. */
	checkVmSudo: authedProcedure
		.input(VmSudoInput)
		.output(VmSudoCheckResult)
		.mutation(({ ctx, input }) =>
			serviceOf(ctx).checkVmSudo(input.itemId, actorName(ctx)),
		),

	setDefaults: authedProcedure
		.input(SetDefaultsInput)
		.output(AutoUpdateDefaults)
		.mutation(({ ctx, input }) =>
			serviceOf(ctx).setDefaults(input, actorName(ctx)),
		),

	setItem: authedProcedure
		.input(SetItemInput)
		.output(AutoUpdateItemView)
		.mutation(({ ctx, input }) =>
			serviceOf(ctx).setItem(input, actorName(ctx)),
		),

	releaseHold: authedProcedure
		.input(ReleaseHoldInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			serviceOf(ctx).releaseHold(input.itemId, actorName(ctx));
			return { ok: true as const };
		}),

	markSeen: authedProcedure
		.input(MarkSeenInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			serviceOf(ctx).markSeen(input.runId);
			return { ok: true as const };
		}),
});
