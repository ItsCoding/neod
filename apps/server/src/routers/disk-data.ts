import {
	DataDiskAttachInput,
	DataDiskEjectArgs,
	DataDiskKeyInput,
	DataDiskList,
	DataDiskPeekArgs,
	DataDiskPeekResult,
	DataDiskRenameInput,
	DataDiskSlotArgs,
	DataDiskUses,
	DataSlot,
	DriveEjectResult,
	JobId,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { actorName } from "../auth/audit.js";
import type { Context } from "../context.js";
import { checkTypedName } from "../disk/drive-actions.js";
import {
	authedProcedure,
	consumeConfirmation,
	requirePanelSession,
	router,
} from "../trpc.js";
import { audit, audited, auditRefused } from "./disk-audit.js";

const dataOf = (ctx: Context) => {
	const data = ctx.services.disk?.data;
	if (!data) throw new NeoError("NOT_FOUND", "Not found");
	return data;
};

/** The owner in the panel: neither an API token nor the Assistant sees or sets up a data disk. */
const panelProcedure = authedProcedure.use(({ ctx, next }) => {
	requirePanelSession(ctx);
	return next();
});

const Ok = z.object({ ok: z.literal(true) });

/**
 * `disk.data.*`: the second disks neod connects at every start. The audit rows name the slot, the drive and the mode;
 * what is on a disk is shown by `peek` and stored nowhere.
 */
export const dataDiskRouter = router({
	list: panelProcedure
		.output(DataDiskList)
		.query(({ ctx }) => dataOf(ctx).list()),

	/** What keeps things on each disk: asked beside the list, as it asks Docker and the machines. */
	uses: panelProcedure
		.output(DataDiskUses)
		.query(({ ctx }) => dataOf(ctx).uses()),

	/**
	 * The owner wrote the recovery key of a disk down, or takes that back. The key is shown in the terminal only: nothing here
	 * asks for it, carries it or says where it is.
	 */
	recoveryKey: panelProcedure
		.input(DataDiskKeyInput)
		.output(Ok)
		.mutation(({ ctx, input }) =>
			audited(
				ctx,
				"disk.data.recoveryKey",
				input.slot,
				{ written: input.written },
				() => {
					dataOf(ctx).recoveryKey(input, actorName(ctx));
					return { ok: true as const };
				},
			),
		),

	/** Looks at a drive before the owner decides: read only, where nothing else sees it. */
	peek: panelProcedure
		.input(DataDiskPeekArgs)
		.output(DataDiskPeekResult)
		.mutation(({ ctx, input }) =>
			audited(ctx, "disk.data.peek", input.driveId, undefined, async () =>
				DataDiskPeekResult.parse(
					await ctx.deps.host.helper.call("datadisk.peek", input),
				),
			),
		),

	/**
	 * Sets up a disk as a job. Erasing is a critical call: what can be refused is refused first, then the typed phrase, then
	 * the password, so that none of them is used up for nothing.
	 */
	attach: panelProcedure
		.input(DataDiskAttachInput)
		.use(async ({ ctx, input, next }) => {
			try {
				await dataOf(ctx).precheck(input);
				if (input.mode === "erase")
					await checkTypedName(
						ctx.deps.host.helper,
						input.driveId,
						input.confirm,
						input.expect,
					);
			} catch (error) {
				auditRefused(
					ctx,
					"disk.data.attach",
					input.driveId,
					{ mode: input.mode },
					error,
				);
				throw error;
			}
			// Not in the block above: a missing confirmation is the page's ordinary first step, and a wrong password is on
			// record where it is typed.
			if (input.mode === "erase") consumeConfirmation(ctx);
			return next();
		})
		.output(z.object({ jobId: JobId, slot: DataSlot }))
		.mutation(async ({ ctx, input }) => {
			const detail = { mode: input.mode };
			try {
				const { jobId, slot } = await dataOf(ctx).attach(input);
				audit(ctx, "disk.data.attach", input.driveId, { ...detail, slot });
				return { jobId: jobId as JobId, slot };
			} catch (error) {
				auditRefused(ctx, "disk.data.attach", input.driveId, detail, error);
				throw error;
			}
		}),

	rename: panelProcedure
		.input(DataDiskRenameInput)
		.output(Ok)
		.mutation(({ ctx, input }) =>
			audited(ctx, "disk.data.rename", input.slot, undefined, () => {
				dataOf(ctx).rename(input);
				return { ok: true as const };
			}),
		),

	/** Connects a disk again, one that was stopped too. */
	retry: panelProcedure
		.input(DataDiskSlotArgs)
		.output(Ok)
		.mutation(({ ctx, input }) =>
			audited(ctx, "disk.data.retry", input.slot, undefined, async () => {
				await dataOf(ctx).retry(input.slot);
				return { ok: true as const };
			}),
		),

	stop: panelProcedure
		.input(DataDiskSlotArgs)
		.output(Ok)
		.mutation(({ ctx, input }) =>
			audited(ctx, "disk.data.stop", input.slot, undefined, async () => {
				await dataOf(ctx).stop(input.slot);
				return { ok: true as const };
			}),
		),

	eject: panelProcedure
		.input(DataDiskEjectArgs)
		.output(DriveEjectResult)
		.mutation(({ ctx, input }) =>
			audited(
				ctx,
				"disk.data.eject",
				input.slot,
				{ drive: input.driveId },
				() => dataOf(ctx).eject(input),
			),
		),

	/** Takes a disk neod has no record of back into the list. */
	adopt: panelProcedure
		.input(DataDiskSlotArgs)
		.output(Ok)
		.mutation(({ ctx, input }) =>
			audited(ctx, "disk.data.adopt", input.slot, undefined, async () => {
				await dataOf(ctx).adopt(input.slot);
				return { ok: true as const };
			}),
		),

	/** Takes away the unit of a set up that was cut off. */
	clear: panelProcedure
		.input(DataDiskSlotArgs)
		.output(Ok)
		.mutation(({ ctx, input }) =>
			audited(ctx, "disk.data.clear", input.slot, undefined, async () => {
				await dataOf(ctx).clear(input.slot);
				return { ok: true as const };
			}),
		),
});
