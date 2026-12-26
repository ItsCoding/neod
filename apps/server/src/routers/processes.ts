import {
	type BoxId,
	NeoError,
	type ProcessesEvent,
	ProcessesInput,
	type ProcessesOverviewEvent,
	ProcessesOverviewQuery,
	ProcessHistoryQuery,
	ProcessTimelineQuery,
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

/** The process overview of this server, or of a second box. NOT_FOUND for a box there is not. */
function overviewOf(ctx: Context, box: BoxId): ProcessOverview {
	forPanel(ctx);
	const overview =
		box === "local"
			? ctx.services.processOverview
			: ctx.services.boxActivity?.processes(box);
	if (!overview) throw new NeoError("NOT_FOUND", "Not found");
	return overview;
}

/**
 * The box a read of the history is about, for the query and the audit: undefined for this server. NOT_FOUND for a box
 * there is not, before anything is read or written down.
 */
function boxOf(
	ctx: Context,
	box: BoxId,
): { id: string; name: string } | undefined {
	if (box === "local") return undefined;
	overviewOf(ctx, box);
	const name = ctx.services.boxes?.list().find((b) => b.id === box)?.name;
	return { id: box, name: name ?? box };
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
		.input(ProcessTimelineQuery)
		.query(async ({ ctx, input: { box, ...input }, signal }) => {
			forPanel(ctx);
			const found = await historyTimeline(
				ctx.deps.db,
				input,
				ctx.deps.clock(),
				{ signal, box: boxOf(ctx, box)?.id },
			);
			// a box removed while it was read answers as to whoever asks now: its rows were going meanwhile
			boxOf(ctx, box);
			return found;
		}),

	/**
	 * Who used the most in a span of the history, with the files seen on the shares. Every call is written down with its
	 * range: one that cannot be written down gets no answer.
	 *
	 * A span of days is read piece by piece. A session has one such reading at a time: a newer request ends the older
	 * one, which fails with CONFLICT.
	 */
	top: authedProcedure
		.input(ProcessHistoryQuery)
		.query(async ({ ctx, input: { box, ...input }, signal }) => {
			forPanel(ctx);
			const computer = boxOf(ctx, box);
			const span = `${new Date(input.from).toISOString()} ${new Date(input.to).toISOString()}`;
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "processes.history",
				target: computer ? `${span} ${computer.name}` : span,
				ip: ctx.ip,
			});
			// One per app, like the other services.
			ctx.services.historyRuns ??= new LatestOnly();
			const found = await ctx.services.historyRuns.run(
				ctx.session.id,
				signal,
				(abort) =>
					historyTop(ctx.deps.db, input, ctx.deps.clock(), {
						signal: abort,
						box: computer?.id,
					}),
			);
			// as above
			boxOf(ctx, box);
			return found;
		}),

	/**
	 * The process overview: every process with what it reads, writes and holds open on the NAS shares, and who causes
	 * each share's traffic. An event at once and then after every look of the sampler, under the same lease, cap and
	 * session check as `live`. It carries file names, so only the panel may ask: no API token, no Assistant run.
	 */
	overview: authedProcedure
		.input(ProcessesOverviewQuery)
		.subscription(async function* ({ ctx, input, signal }) {
			const overview = overviewOf(ctx, input.box);
			const computer = boxOf(ctx, input.box);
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
					target: computer ? `${input.view} ${computer.name}` : input.view,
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
			let gone = false;
			const off = overview.onClose(() => {
				gone = true;
				wake();
			});
			try {
				while (!signal?.aborted) {
					if (!sessionActive(ctx, ctx.session))
						throw new NeoError("UNAUTHENTICATED", "Sign in first");
					// the box was removed: nothing more comes, and the list says so instead of standing still
					if (gone) throw new NeoError("NOT_FOUND", "There is no such box");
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
				off();
				lease.cancel();
				stop();
			}
		}),
});
