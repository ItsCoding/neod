import { NeoError, StackName } from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { MAX_IDS } from "../media/service.js";
import { authedProcedure, router } from "../trpc.js";

const mediaOf = (ctx: Context) => {
	const media = ctx.services.media;
	if (!media) throw new NeoError("NOT_FOUND", "Not found");
	return media;
};

const audit = (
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

const Stack = z.object({ stack: StackName });
const Ids = z.object({
	stack: StackName,
	ids: z.array(z.string().min(1).max(64)).min(1).max(MAX_IDS),
});

/**
 * TV versions for Jellyfin stacks (docs/superpowers/specs/2026-11-27-tv-versions-design.md). Every procedure needs a session;
 * converting, stopping, moving and deleting a TV version write audit rows.
 */
export const mediaRouter = router({
	/** Whether the stack's page shows the tab: a Jellyfin service with a media folder and a GPU device. */
	supported: authedProcedure
		.input(Stack)
		.query(({ ctx, input }) => mediaOf(ctx).supported(input.stack)),

	list: authedProcedure
		.input(Stack)
		.query(({ ctx, input }) => mediaOf(ctx).list(input.stack)),

	scan: authedProcedure.input(Stack).mutation(async ({ ctx, input }) => {
		const { jobId } = await mediaOf(ctx).scan(input.stack);
		audit(ctx, "media.scan", input.stack, { job: jobId });
		return { jobId };
	}),

	convert: authedProcedure.input(Ids).mutation(async ({ ctx, input }) => {
		const r = await mediaOf(ctx).convert(input.stack, input.ids);
		audit(ctx, "media.convert", input.stack, {
			job: r.jobId,
			movies: input.ids,
		});
		return r;
	}),

	/** Stop: cancels the stack's conversion job (audited, which `jobs.cancel` is not). */
	stop: authedProcedure.input(Stack).mutation(async ({ ctx, input }) => {
		const { stopped } = await mediaOf(ctx).stop(input.stack);
		audit(ctx, "media.stop", input.stack, { jobs: stopped });
		return { stopped: stopped.length };
	}),

	/** Rough time and size per movie; the dialog labels them as estimates. */
	estimate: authedProcedure
		.input(Ids)
		.query(({ ctx, input }) => mediaOf(ctx).estimate(input.stack, input.ids)),

	movePreview: authedProcedure
		.input(Ids)
		.query(({ ctx, input }) =>
			mediaOf(ctx).movePreview(input.stack, input.ids),
		),

	move: authedProcedure.input(Ids).mutation(async ({ ctx, input }) => {
		const { jobId } = await mediaOf(ctx).move(input.stack, input.ids);
		audit(ctx, "media.move", input.stack, { job: jobId, movies: input.ids });
		return { jobId };
	}),

	deleteVersion: authedProcedure
		.input(z.object({ stack: StackName, id: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			await mediaOf(ctx).deleteVersion(input.stack, input.id);
			audit(ctx, "media.deleteVersion", input.stack, { movie: input.id });
			return { ok: true as const };
		}),
});
