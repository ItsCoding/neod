import {
	NeoError,
	type ProcessesEvent,
	ProcessesInput,
	type ProcessesOverviewEvent,
	ProcessesOverviewInput,
	ProcessHistoryRange,
	ProcessTimelineInput,
} from "@neo/shared";
import { ProcessesService } from "../activity/processes.js";
import {
	historyTimeline,
	historyTop,
	LatestOnly,
} from "../activity/procs/history-query.js";
import type { ProcessOverview } from "../activity/procs/overview.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import {
	authedProcedure,
	isPanelSession,
	router,
	sessionActive,
} from "../trpc.js";

/**
 * What the overview and its history show carries file names, so only the panel may ask: no API token, no Assistant run.
 * NOT_FOUND without the feature `activity`.
 */
function forPanel(ctx: Context): void {
	if (!ctx.deps.config.features.includes("activity"))
		throw new NeoError("NOT_FOUND", "Not found");
	if (!isPanelSession(ctx))
		throw new NeoError("FORBIDDEN", "Only the panel can ask for this");
}

/** The process overview of this app. */
function overviewOf(ctx: Context): ProcessOverview {
	forPanel(ctx);
	if (!ctx.services.processOverview)
		throw new NeoError("NOT_FOUND", "Not found");
	return ctx.services.processOverview;
}

/** The Processes service of this app; the feature `activity` off makes the whole router not exist as far as the caller can tell. */
function processesOf(ctx: Context): ProcessesService {
	if (!ctx.deps.config.features.includes("activity"))
		throw new NeoError("NOT_FOUND", "Not found");
	// One service per app: `ctx.services` is the same object for every request.
	ctx.services.processes ??= new ProcessesService({
		helper: ctx.deps.host.helper,
		docker: ctx.deps.config.features.includes("docker")
			? ctx.deps.host.docker
			: undefined,
		clock: ctx.deps.clock,
	});
	return ctx.services.processes;
}

export const processesRouter = router({
	/**
	 * The busiest processes, one list now and a new one every few seconds, only while the Processes tab is open. The first
	 * message is a list (or `unavailable` with what to do), the last is `lease-ended` after five minutes: the tab asks again
	 * while it is open and visible. It shows the command lines of every user, redacted as well as can be done, so it needs
	 * a signed-in session like the terminal; reading them is audited once per subscription. There is no one-shot query:
	 * every list comes through the lease, the cap per session and the audit.
	 */
	live: authedProcedure.input(ProcessesInput).subscription(async function* ({
		ctx,
		input,
		signal,
	}) {
		const service = processesOf(ctx);
		const queue: ProcessesEvent[] = [];
		let wake = () => {};
		// The cap per session is checked first (it throws before anything starts), so a refused subscription writes no row.
		const stop = service.watch(
			ctx.session.id,
			input.sort,
			input.limit,
			(event) => {
				// A slow reader keeps the newest list only.
				queue.length = 0;
				queue.push(event);
				wake();
			},
		);
		try {
			// A subscription that cannot be written down does not run.
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "processes.watch",
				target: `${input.sort} ${input.limit}`,
				ip: ctx.ip,
			});
		} catch (error) {
			stop();
			throw error;
		}
		const lease = service.lease();
		let ended = false;
		void lease.expired.then(() => {
			ended = true;
			wake();
		});
		signal?.addEventListener("abort", () => wake());
		try {
			while (!signal?.aborted) {
				// A revoked or expired session must not keep receiving what the socket opened with.
				if (!sessionActive(ctx, ctx.session))
					throw new NeoError("UNAUTHENTICATED", "Sign in first");
				const event = queue.shift();
				if (event) {
					yield event;
					continue;
				}
				if (ended) {
					yield { kind: "lease-ended" } satisfies ProcessesEvent;
					return;
				}
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		} finally {
			lease.cancel();
			stop();
		}
	}),

	/** Bars of the recorded history: what moved on each share and on the server's drives. No file names in it. */
	timeline: authedProcedure
		.input(ProcessTimelineInput)
		.query(({ ctx, input, signal }) => {
			forPanel(ctx);
			return historyTimeline(ctx.deps.db, input, ctx.deps.clock(), { signal });
		}),

	/**
	 * Who used the most in a span of the history, with the files seen on the shares. Every call is written down with its
	 * range: one that cannot be written down gets no answer.
	 *
	 * A span of days is read piece by piece. A session has one such reading at a time: a newer request ends the older
	 * one, which fails with CONFLICT.
	 */
	top: authedProcedure
		.input(ProcessHistoryRange)
		.query(({ ctx, input, signal }) => {
			forPanel(ctx);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "processes.history",
				target: `${new Date(input.from).toISOString()} ${new Date(input.to).toISOString()}`,
				ip: ctx.ip,
			});
			// One per app, like the other services.
			ctx.services.historyRuns ??= new LatestOnly();
			return ctx.services.historyRuns.run(ctx.session.id, signal, (abort) =>
				historyTop(ctx.deps.db, input, ctx.deps.clock(), { signal: abort }),
			);
		}),

	/**
	 * The process overview: every process with what it reads, writes and holds open on the NAS shares, and who causes
	 * each share's traffic. An event at once and then after every look of the sampler, under the same lease, cap and
	 * session check as `live`. It carries file names, so only the panel may ask: no API token, no Assistant run.
	 */
	overview: authedProcedure
		.input(ProcessesOverviewInput)
		.subscription(async function* ({ ctx, input, signal }) {
			const overview = overviewOf(ctx);
			const queue: ProcessesOverviewEvent[] = [];
			let wake = () => {};
			// The cap first (it throws before anything starts), so a refused subscription writes no row.
			const stop = overview.watch(ctx.session.id, input.view, (event) => {
				// A slow reader keeps the newest only.
				queue.length = 0;
				queue.push(event);
				wake();
			});
			try {
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "processes.overview",
					target: input.view,
					ip: ctx.ip,
				});
			} catch (error) {
				stop();
				throw error;
			}
			const lease = overview.lease();
			let ended = false;
			void lease.expired.then(() => {
				ended = true;
				wake();
			});
			signal?.addEventListener("abort", () => wake());
			try {
				while (!signal?.aborted) {
					if (!sessionActive(ctx, ctx.session))
						throw new NeoError("UNAUTHENTICATED", "Sign in first");
					const event = queue.shift();
					if (event) {
						yield event;
						continue;
					}
					if (ended) {
						yield { kind: "lease-ended" } satisfies ProcessesOverviewEvent;
						return;
					}
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
			} finally {
				lease.cancel();
				stop();
			}
		}),
});
