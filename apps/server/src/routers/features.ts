import { authedProcedure, router } from "../trpc.js";

export const featuresRouter = router({
	/** Only built features are listed; the UI hides the rest instead of showing them disabled. */
	list: authedProcedure.query(({ ctx }) => ctx.deps.config.features),
});
