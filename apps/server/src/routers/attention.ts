import { AttentionItem, NeoError } from "@neo/shared";
import { z } from "zod";
import { AttentionService } from "../attention.js";
import type { Context } from "../context.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";

const POLL_MS = 30_000;
const DEBOUNCE_MS = 250;

const serviceOf = (ctx: Context) =>
	new AttentionService(
		ctx.services.machines,
		ctx.services.stacks,
		ctx.services.attentionSources,
		ctx.services.storage,
		ctx.services.backups,
	);

export const attentionRouter = router({
	list: authedProcedure
		.output(z.array(AttentionItem))
		.query(({ ctx }) => serviceOf(ctx).list()),

	/** The list now, then again whenever it changes (machines change, the pool is looked at every 30 s). */
	watch: authedProcedure.subscription(async function* ({ ctx, signal }) {
		const machines = ctx.services.machines;
		const stacks = ctx.services.stacks;
		const service = serviceOf(ctx);
		let wake = () => {};
		let dirty = false;
		const onChange = () => {
			dirty = true;
			wake();
		};
		machines?.events.on("change", onChange);
		stacks?.events.on("change", onChange);
		// A share that stops answering (or starts again) is an item that appears or goes.
		const offStorage = ctx.services.storage?.onChange(onChange);
		// A chat that needs the owner (an approval, a failed run, a sign-in) is an item that appears or goes at once.
		const offAssistant = ctx.services.assistant?.onAttentionChange(onChange);
		// A box that goes away or comes back, or is refused, is an item that appears or goes at once.
		const offBoxes = ctx.services.boxes?.onChange(onChange);
		signal?.addEventListener("abort", () => wake());
		const active = () => {
			if (!ctx.session || !sessionActive(ctx, ctx.session))
				throw new NeoError("UNAUTHENTICATED", "Sign in first");
		};
		let last = "";
		try {
			while (!signal?.aborted) {
				active();
				// Cleared before the read: an event that arrives during it is not lost.
				dirty = false;
				const items = await service.list();
				const text = JSON.stringify(items);
				if (text !== last) {
					last = text;
					yield items;
				}
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, POLL_MS);
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
					if (dirty || signal?.aborted) wake();
				});
				// A burst of machine events is one re-read.
				if (dirty && !signal?.aborted)
					await new Promise((done) => setTimeout(done, DEBOUNCE_MS));
			}
		} finally {
			machines?.events.off("change", onChange);
			stacks?.events.off("change", onChange);
			offStorage?.();
			offAssistant?.();
			offBoxes?.();
		}
	}),
});
