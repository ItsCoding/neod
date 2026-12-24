import {
	ActivityEventsInput,
	ActivityHistoryInput,
	type ActivityLiveEvent,
	ActivitySeriesInput,
	DiskUseInput,
	DiskUseView,
	type HardwareLive,
	HardwareSeriesInput,
	NeoError,
} from "@neo/shared";
import type { Context } from "../context.js";
import { diskUseView } from "../diskuse/view.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";

/** The Activity service of this request; with the feature off the whole router does not exist as far as the caller can tell. */
function activityOf(ctx: Context) {
	const activity = ctx.services.activity;
	if (!ctx.deps.config.features.includes("activity") || !activity) {
		throw new NeoError("NOT_FOUND", "Not found");
	}
	return activity;
}

/**
 * Everything here is a read: no audit rows and nothing but a session. Numbers about the host's own workloads are what the owner already
 * sees on the Docker and Machines pages.
 */
export const activityRouter = router({
	/** The first message is a snapshot (the newest round, or null before the first), then one delta per round. */
	live: authedProcedure.subscription(async function* ({ ctx, signal }) {
		const activity = activityOf(ctx);
		const queue: ActivityLiveEvent[] = [];
		let wake = () => {};
		const unsubscribe = activity.subscribe((event) => {
			queue.push(event);
			wake();
		});
		signal?.addEventListener("abort", () => wake());
		try {
			while (!signal?.aborted) {
				const event = queue.shift();
				if (event) {
					// The context was built when the socket opened: a revoked or expired session must not keep receiving.
					if (!sessionActive(ctx, ctx.session)) {
						throw new NeoError("UNAUTHENTICATED", "Sign in first");
					}
					// A slow client sees the newest round, not a growing backlog of old ones.
					if (event.kind === "delta") {
						while (queue.length > 0 && queue[0]?.kind === "delta")
							queue.shift();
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

	/** The newest round, for a page that does not need to follow it. */
	snapshot: authedProcedure.query(({ ctx }) => activityOf(ctx).snapshot()),

	/** One series over a range, oldest first; the tier that answers depends on the range. */
	history: authedProcedure
		.input(ActivityHistoryInput)
		.query(({ ctx, input }) => activityOf(ctx).history(input)),

	/** Every series of a kind over a short range: the sparklines of a table. */
	series: authedProcedure
		.input(ActivitySeriesInput)
		.query(({ ctx, input }) => activityOf(ctx).series(input)),

	/** Who read and wrote how much on the drives of a box: today, or the last 7 or 30 days, from the stored sums. */
	diskUse: authedProcedure
		.input(DiskUseInput)
		.output(DiskUseView)
		.query(({ ctx, input }) => {
			activityOf(ctx);
			const { diskUse, driveHealth } = ctx.services;
			if (!diskUse || !driveHealth)
				throw new NeoError("NOT_FOUND", "Not found");
			return diskUseView({ counts: diskUse, health: driveHealth }, input);
		}),

	/** Load, swap, pressure, disks with their fill forecast, sensors, failed units. */
	system: authedProcedure.query(({ ctx }) => activityOf(ctx).system()),

	/** The events timeline, newest first; a subject narrows it to one stack, machine or container. */
	events: authedProcedure
		.input(ActivityEventsInput)
		.query(({ ctx, input }) => activityOf(ctx).listEvents(input)),

	/**
	 * The Hardware tab: per-thread CPU, temperature, power, GPU, memory, disks, NFS and TCP. All reads. The sources that did not
	 * answer are explained in `facts.sources` with fixed sentences; nothing the helper or the kernel wrote reaches the client.
	 */
	hardware: router({
		/** The newest reading first (once there is one), then one per round. Sampling speeds up to 5 s while this is open. */
		live: authedProcedure.subscription(async function* ({ ctx, signal }) {
			const activity = activityOf(ctx);
			const queue: HardwareLive[] = [];
			let wake = () => {};
			const unsubscribe = activity.subscribeHardware((live) => {
				queue.push(live);
				wake();
			});
			signal?.addEventListener("abort", () => wake());
			try {
				while (!signal?.aborted) {
					const live = queue.shift();
					if (live) {
						// The context was built when the socket opened: a revoked or expired session must not keep receiving.
						if (!sessionActive(ctx, ctx.session)) {
							throw new NeoError("UNAUTHENTICATED", "Sign in first");
						}
						// A slow client sees the newest reading, not a growing backlog of old ones.
						queue.length = 0;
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

		/** Named series over a range, oldest first; the tier that answers depends on the range. */
		series: authedProcedure
			.input(HardwareSeriesInput)
			.query(({ ctx, input }) => activityOf(ctx).hardwareSeries(input)),

		/** The power profile, the CPU model, and why a source has no numbers. */
		facts: authedProcedure.query(({ ctx }) => activityOf(ctx).hardwareFacts()),
	}),
});
