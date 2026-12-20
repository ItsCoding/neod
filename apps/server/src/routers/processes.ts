import { NeoError, type ProcessesEvent, ProcessesInput } from "@neo/shared";
import { ProcessesService } from "../activity/processes.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";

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
});
