import { CustomColorInput, HexColor } from "@neo/shared";
import { z } from "zod";
import type { Context } from "../context.js";
import { LookStore } from "../look/store.js";
import { authedProcedure, router } from "../trpc.js";

// "Your colours": the owner's own colours that every colour field offers again. A box, a machine or a saved server keeps the
// colour itself, not a reference to this list, so taking one off the list changes nothing else.

const storeOf = (ctx: Context): LookStore =>
	new LookStore(ctx.deps.db, ctx.deps.clock);

export const lookRouter = router({
	custom: router({
		list: authedProcedure
			.output(z.array(HexColor))
			.query(({ ctx }) => storeOf(ctx).custom()),
		add: authedProcedure
			.input(CustomColorInput)
			.output(z.array(HexColor))
			.mutation(({ ctx, input }) => storeOf(ctx).addCustom(input.color)),
		remove: authedProcedure
			.input(CustomColorInput)
			.output(z.array(HexColor))
			.mutation(({ ctx, input }) => storeOf(ctx).removeCustom(input.color)),
	}),
});
