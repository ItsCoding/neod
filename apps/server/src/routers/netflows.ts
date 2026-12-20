import { isIP } from "node:net";
import {
	DismissNewInput,
	FlowAlertInput,
	type FlowLive,
	FlowOwners,
	FlowOwnersInput,
	FlowQueryInput,
	FlowQueryResult,
	FlowSeries,
	FlowSeriesInput,
	JobId,
	NeoError,
	NetflowsStatus,
	NewDestination,
	OwnerKey,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";

/** The Network tab lives in the Activity app: with the feature off the whole router does not exist as far as the caller can tell. */
function netflowsOf(ctx: Context) {
	const service = ctx.services.netflows;
	if (!ctx.deps.config.features.includes("activity") || !service)
		throw new NeoError("NOT_FOUND", "Not found");
	return service;
}

/** Names and ids only: an owner key, never an address or a connection. */
const audit = (
	ctx: Context,
	action: string,
	target?: string,
	detail?: Record<string, unknown>,
) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
		detail,
	});

/**
 * Reads need a session; every change needs a signed-in session and writes an audit row. What the tab shows is the owner's own
 * traffic; the capture itself runs in units that only the switch (`setEnabled`) starts and stops.
 */
export const netflowsRouter = router({
	status: authedProcedure
		.output(NetflowsStatus)
		.query(({ ctx }) => netflowsOf(ctx).status()),

	query: authedProcedure
		.input(FlowQueryInput)
		.output(FlowQueryResult)
		.query(({ ctx, input }) => netflowsOf(ctx).query(input)),

	/** The owners with traffic in a range: a small answer for the pickers, instead of a whole query with its globe and diagram. */
	owners: authedProcedure
		.input(FlowOwnersInput)
		.output(FlowOwners)
		.query(({ ctx, input }) => netflowsOf(ctx).owners(input.range)),

	/** The history of one row of the table (its sparkline). */
	series: authedProcedure
		.input(FlowSeriesInput)
		.output(FlowSeries)
		.query(({ ctx, input }) => netflowsOf(ctx).series(input)),

	newDestinations: authedProcedure
		.output(z.array(NewDestination))
		.query(({ ctx }) => netflowsOf(ctx).newDestinations()),

	/** The owners whose "Tell me" switch is on. */
	alerts: authedProcedure
		.output(z.array(OwnerKey))
		.query(({ ctx }) => netflowsOf(ctx).alerts() as OwnerKey[]),

	/** The connections of the last minute and the ticker, now and then every two seconds, only while subscribed. */
	live: authedProcedure.subscription(async function* ({ ctx, signal }) {
		const service = netflowsOf(ctx);
		const queue: FlowLive[] = [];
		let wake = () => {};
		const unsubscribe = service.live((live) => {
			queue.push(live);
			wake();
		});
		signal?.addEventListener("abort", () => wake());
		try {
			while (!signal?.aborted) {
				const live = queue.shift();
				if (live) {
					// The context was built when the socket opened: a revoked or expired session must not keep receiving.
					if (!sessionActive(ctx, ctx.session))
						throw new NeoError("UNAUTHENTICATED", "Sign in first");
					// A slow client sees the newest snapshot, with the ticker items it missed folded in.
					while (queue.length > 0) {
						const next = queue.shift();
						if (next) live.ticker.push(...next.ticker);
						if (next) {
							live.at = next.at;
							live.rows = next.rows;
							live.lossy = next.lossy;
						}
					}
					live.ticker = live.ticker.slice(-100);
					yield live;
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

	setEnabled: authedProcedure
		.input(z.object({ enabled: z.boolean() }).strict())
		.output(NetflowsStatus)
		.mutation(async ({ ctx, input }) => {
			const service = netflowsOf(ctx);
			const status = input.enabled ? await service.enable() : service.disable();
			audit(ctx, input.enabled ? "netflows.enable" : "netflows.disable");
			return status;
		}),

	setAlert: authedProcedure
		.input(FlowAlertInput)
		.output(z.object({ ok: z.literal(true) }))
		.mutation(({ ctx, input }) => {
			netflowsOf(ctx).setAlert(input.owner, input.on);
			audit(ctx, "netflows.alert", input.owner, { on: input.on });
			return { ok: true as const };
		}),

	dismissNew: authedProcedure
		.input(DismissNewInput)
		.output(z.object({ ok: z.literal(true) }))
		.mutation(({ ctx, input }) => {
			netflowsOf(ctx).dismissNew(input.owner, input.key);
			audit(
				ctx,
				"netflows.dismiss",
				input.owner,
				// the key is a name or an address: an address is not written down
				isIP(input.key) === 0 ? { key: input.key } : { basis: "ip" },
			);
			return { ok: true as const };
		}),

	/** "Delete flow history": the buckets, the daily rows and what was seen; the "Tell me" switches stay. */
	deleteHistory: authedProcedure
		.output(z.object({ ok: z.literal(true) }))
		.mutation(({ ctx }) => {
			netflowsOf(ctx).deleteHistory();
			audit(ctx, "netflows.history.delete");
			return { ok: true as const };
		}),

	/** "Update now" of the location databases: starts the `geoip.update` job. */
	geoipUpdate: authedProcedure
		.output(z.object({ jobId: JobId }))
		.mutation(async ({ ctx }) => {
			const job = await netflowsOf(ctx).geoipUpdate();
			audit(ctx, "netflows.geoip.update", undefined, { job: job.id });
			return { jobId: job.id };
		}),
});
