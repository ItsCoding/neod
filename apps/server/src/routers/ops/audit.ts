import {
	AuditCount,
	AuditExport,
	AuditExportInput,
	AuditFilter,
	AuditKept,
	AuditListInput,
	AuditPage,
	AuditRetention,
} from "@neo/shared";
import { z } from "zod";
import { consumeConfirmation, router } from "../../trpc.js";
import { audit, opsOf, ownerProcedure, whoOf } from "./common.js";

export const auditRouter = router({
	list: ownerProcedure
		.input(AuditListInput)
		.output(AuditPage)
		.query(({ ctx, input }) =>
			opsOf(ctx).audit.list(input.filter, whoOf(ctx).sees, input.beforeId),
		),

	count: ownerProcedure
		.input(z.strictObject({ filter: AuditFilter }))
		.output(AuditCount)
		.query(({ ctx, input }) =>
			opsOf(ctx).audit.count(input.filter, whoOf(ctx).sees),
		),

	/** A change, so that a network that may only look gets no copy. */
	export: ownerProcedure
		.input(AuditExportInput)
		.output(AuditExport)
		.mutation(async ({ ctx, input }) => {
			const file = await opsOf(ctx).audit.export(
				input.filter,
				input.format,
				whoOf(ctx).sees,
			);
			// what was searched for stays with who searched
			const { search, ...filter } = input.filter;
			audit(ctx, "ops.audit.export", input.format, {
				rows: file.rows,
				filter,
				...(search !== undefined && { searched: true }),
			});
			return file;
		}),

	retention: router({
		get: ownerProcedure
			.output(AuditKept)
			.query(({ ctx }) => opsOf(ctx).retention.state()),

		/** Keeping less deletes what others may want to know: that takes the password. */
		set: ownerProcedure
			.input(AuditRetention)
			.output(AuditKept)
			.mutation(({ ctx, input }) => {
				const { retention } = opsOf(ctx);
				const before = retention.get();
				if (input.days < before.days) consumeConfirmation(ctx);
				if (input.days !== before.days) {
					retention.set(input);
					audit(ctx, "audit.retention.set", `${input.days} days`, {
						before: before.days,
					});
				}
				return retention.state();
			}),
	}),
});
