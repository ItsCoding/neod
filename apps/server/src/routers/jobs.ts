import {
	JobIdInput,
	JobListInput,
	JobLogTailInput,
	JobView,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import type { Context } from "../context.js";
import { isFinal } from "../jobs/store.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";
import { Ok } from "./stub.js";

const jobsOf = (ctx: Context) => ctx.services.jobs;

export const jobsRouter = router({
	list: authedProcedure
		.input(JobListInput)
		.output(z.array(JobView))
		.query(({ ctx, input }) => jobsOf(ctx).list(input)),

	get: authedProcedure
		.input(JobIdInput)
		.output(JobView)
		.query(({ ctx, input }) => {
			const view = jobsOf(ctx).get(input.id);
			if (!view) throw new NeoError("NOT_FOUND", "No such job");
			return view;
		}),

	/** The current view first, then every change, until the job is final. The session is re-checked before each yield. */
	watch: authedProcedure.input(JobIdInput).subscription(async function* ({
		ctx,
		input,
		signal,
	}) {
		const jobs = jobsOf(ctx);
		let dirty = true;
		let wake = () => {};
		const unsubscribe = jobs.watch(input.id, () => {
			dirty = true;
			wake();
		});
		signal?.addEventListener("abort", () => wake());
		try {
			while (!signal?.aborted) {
				if (!dirty) {
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
					continue;
				}
				dirty = false;
				// The context was built when the socket opened: a revoked or expired session must not keep receiving.
				if (!ctx.session || !sessionActive(ctx, ctx.session)) {
					throw new NeoError("UNAUTHENTICATED", "Sign in first");
				}
				const view = jobs.get(input.id);
				if (!view) return;
				yield view;
				if (isFinal(view.state)) return;
			}
		} finally {
			unsubscribe();
		}
	}),

	cancel: authedProcedure
		.input(JobIdInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			await jobsOf(ctx).cancel(input.id);
			return { ok: true as const };
		}),

	/**
	 * The job's log from line `fromLine` on, then every new line until the job is over (the last piece has
	 * `final: true`). The lines were redacted when they were written. The session is re-checked before each yield.
	 */
	logTail: authedProcedure
		.input(JobLogTailInput)
		.subscription(async function* ({ ctx, input, signal }) {
			const jobs = jobsOf(ctx);
			if (!jobs.get(input.id)) throw new NeoError("NOT_FOUND", "No such job");
			let wake = () => {};
			const unsubscribe = jobs.watch(input.id, () => wake());
			signal?.addEventListener("abort", () => wake());
			let from = input.fromLine;
			try {
				while (!signal?.aborted) {
					if (!ctx.session || !sessionActive(ctx, ctx.session)) {
						throw new NeoError("UNAUTHENTICATED", "Sign in first");
					}
					const view = jobs.get(input.id);
					const over = !view || isFinal(view.state);
					const piece = jobs.logLines(input.id, from, LOG_PIECE_LINES, over);
					const done = over && piece.next >= piece.total;
					if (piece.lines.length > 0 || done) {
						from = piece.next;
						yield { lines: piece.lines, nextLine: piece.next, final: done };
						if (done) return;
						continue;
					}
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, LOG_POLL_MS);
						wake = () => {
							clearTimeout(timer);
							resolve();
						};
						if (signal?.aborted) wake();
					});
				}
			} finally {
				unsubscribe();
			}
		}),
});

const LOG_PIECE_LINES = 500;
const LOG_POLL_MS = 400;
