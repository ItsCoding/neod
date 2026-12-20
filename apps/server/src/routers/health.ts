import { procedure, router } from "../trpc.js";

export const healthStatus = (version: string) => ({
	ok: true as const,
	version,
});

export const healthRouter = router({
	get: procedure.query(({ ctx }) => healthStatus(ctx.deps.config.version)),
});
