import {
	appsOfJob,
	JobIdInput,
	JobListInput,
	JobLogTailInput,
	JobView,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { checkAccess } from "../access/enforce.js";
import { assertJobActs, hiddenAppOf, jobShown } from "../access/jobs.js";
import { auditActor } from "../auth/audit.js";
import type { Context } from "../context.js";
import { isFinal } from "../jobs/store.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";
import { Ok } from "./stub.js";

const jobsOf = (ctx: Context) => ctx.services.jobs;

export const jobsRouter = router({
	list: authedProcedure
		.input(JobListInput)
		.output(z.array(JobView))
		.query(({ ctx, input }) =>
			jobsOf(ctx)
				.list(input)
				.map((view) => jobShown(ctx, view)),
		),

	get: authedProcedure
		.input(JobIdInput)
		.output(JobView)
		.query(({ ctx, input }) => {
			const view = jobsOf(ctx).get(input.id);
			if (!view) throw new NeoError("NOT_FOUND", "No such job");
			return jobShown(ctx, view);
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
				yield jobShown(ctx, view);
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
			const jobs = jobsOf(ctx);
			// judged here, by the job's own app (`access.map` lets the call through to this)
			const kind = jobs.get(input.id)?.kind;
			try {
				assertJobActs(ctx, kind);
			} catch (error) {
				ctx.services.access?.refused(
					`${appsOfJob(kind).join("+")} change`,
					ctx.ip,
					auditActor(ctx).actor,
				);
				throw error;
			}
			await jobs.cancel(input.id);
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
			const job = jobs.get(input.id);
			if (!job) throw new NeoError("NOT_FOUND", "No such job");
			// the log says more than the kind and state: not where the job's app is hidden, also from a later moment on
			const assertShown = () => {
				const hidden = hiddenAppOf(ctx, job.kind);
				if (hidden) checkAccess(ctx, hidden, "view");
			};
			assertShown();
			let wake = () => {};
			const unsubscribe = jobs.watch(input.id, () => wake());
			signal?.addEventListener("abort", () => wake());
			let from = input.fromLine;
			try {
				while (!signal?.aborted) {
					if (!ctx.session || !sessionActive(ctx, ctx.session)) {
						throw new NeoError("UNAUTHENTICATED", "Sign in first");
					}
					assertShown();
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
