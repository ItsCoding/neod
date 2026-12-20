import { NeoError } from "@neo/shared";
import { z } from "zod";
import type { MetricsEvent } from "../metrics/service.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";

export const metricsRouter = router({
	/** The first message is a snapshot, then one delta per sample. Every subscription starts with a snapshot, so a reconnect resyncs. */
	live: authedProcedure.subscription(async function* ({ ctx, signal }) {
		const queue: MetricsEvent[] = [];
		let wake = () => {};
		const unsubscribe = ctx.metrics.subscribe((event) => {
			queue.push(event);
			wake();
		});
		// tRPC calls return() on the generator only once its pending await settles, so wake it on abort too.
		signal?.addEventListener("abort", () => wake());
		try {
			while (!signal?.aborted) {
				const event = queue.shift();
				if (event) {
					// The context was built when the socket opened: a revoked or expired session must not keep receiving.
					if (!sessionActive(ctx, ctx.session)) {
						throw new NeoError("UNAUTHENTICATED", "Sign in first");
					}
					yield event;
					continue;
				}
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		} finally {
			unsubscribe();
		}
	}),

	history: authedProcedure
		.input(z.object({ range: z.enum(["1h", "6h", "24h", "7d"]) }))
		.query(({ ctx, input }) => ctx.metrics.history(input.range)),
});
