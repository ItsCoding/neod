import {
	DockerStoreLeft,
	DockerStoreMoveInput,
	DockerStorePlaceArgs,
	DockerStoreView,
	JobId,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import type { Context } from "../context.js";
import { authedProcedure, requirePanelSession, router } from "../trpc.js";
import { audited } from "./disk-audit.js";

const storeOf = (ctx: Context) => {
	const store = ctx.services.disk?.dockerStore;
	if (!store) throw new NeoError("NOT_FOUND", "Not found");
	return store;
};

/** The owner in the panel: every app stops for this, so neither an API token nor the Assistant can ask for it. */
const panelProcedure = authedProcedure.use(({ ctx, next }) => {
	requirePanelSession(ctx);
	return next();
});

/** `disk.docker.*`: Docker's images, layers and build cache on another disk of this server. */
export const dockerStoreRouter = router({
	/** Null on a server without Docker. */
	get: panelProcedure
		.output(DockerStoreView.nullable())
		.query(({ ctx }) => ctx.services.disk?.dockerStore?.view() ?? null),

	/** Stops every app, copies and compares, and starts them again: a job. */
	move: panelProcedure
		.input(DockerStoreMoveInput)
		.output(z.object({ jobId: JobId }))
		.mutation(({ ctx, input }) =>
			audited(ctx, "disk.docker.move", input.to, undefined, async () => ({
				jobId: (await storeOf(ctx).move(input.to)).jobId as JobId,
			})),
		),

	/** Without the disk: the copy from before the move, or an empty store and the stacks made again from their files. */
	useSystem: panelProcedure
		.output(DockerStoreLeft.extend({ stacks: z.number().int() }))
		.mutation(({ ctx }) =>
			audited(ctx, "disk.docker.useSystem", "system", undefined, () =>
				storeOf(ctx).useSystem(),
			),
		),

	/** Deletes what a move left on a disk. The helper refuses the store Docker uses. */
	removeCopy: panelProcedure
		.input(DockerStorePlaceArgs)
		.output(z.object({ ok: z.literal(true) }))
		.mutation(({ ctx, input }) =>
			audited(
				ctx,
				"disk.docker.removeCopy",
				input.place,
				undefined,
				async () => {
					await storeOf(ctx).removeCopy(input.place);
					return { ok: true as const };
				},
			),
		),
});
