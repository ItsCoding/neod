import { hostname } from "node:os";
import {
	ActivityBoxInput,
	type ActivityBoxView,
	ActivityEventsQuery,
	ActivityHistoryQuery,
	type ActivityLiveEvent,
	ActivitySeriesQuery,
	type BoxId,
	DiskUseInput,
	DiskUseView,
	type HardwareLive,
	HardwareSeriesQuery,
	LOCAL_DEFAULT_COLOR,
	NeoError,
} from "@neo/shared";
import type { Context } from "../context.js";
import { diskUseView } from "../diskuse/view.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";

/**
 * The Activity service of this request: this server's, or a second box's. With the feature off the whole router does not
 * exist as far as the caller can tell. NOT_FOUND for a box there is not.
 */
function activityOf(ctx: Context, box: BoxId = "local") {
	const activity = ctx.services.activity;
	if (!ctx.deps.config.features.includes("activity") || !activity) {
		throw new NeoError("NOT_FOUND", "Not found");
	}
	if (box === "local") return activity;
	const boxes = ctx.services.boxActivity;
	if (!boxes) throw new NeoError("NOT_FOUND", "There is no such box");
	return boxes.for(box);
}

/**
 * Everything here is a read: no audit rows and nothing but a session. Numbers about the host's own workloads are what the owner already
 * sees on the Docker and Machines pages.
 */
export const activityRouter = router({
	/** The computers there are numbers of: this server first, then each box, with how current its numbers are. */
	boxes: authedProcedure.query(({ ctx }): ActivityBoxView[] => {
		const own = activityOf(ctx);
		const here = {
			box: "local" as const,
			state: "live" as const,
			since: null,
			lastAt: own.snapshot()?.at ?? null,
		};
		const boxes = ctx.services.boxes?.list() ?? [];
		const local = boxes.find((b) => b.id === "local");
		const others = ctx.services.boxActivity
			? boxes.filter((b) => b.id !== "local")
			: [];
		return [
			{
				...here,
				name: local?.name ?? hostname(),
				color: local?.color ?? LOCAL_DEFAULT_COLOR,
			},
			...others.map((b) => ({
				box: b.id,
				name: b.name,
				color: b.color,
				// biome-ignore lint/style/noNonNullAssertion: `others` is empty without it
				...ctx.services.boxActivity!.state(b.id),
			})),
		];
	}),

	/** The first message is a snapshot (the newest round, or null before the first), then one delta per round. */
	live: authedProcedure
		.input(ActivityBoxInput.optional())
		.subscription(async function* ({ ctx, input, signal }) {
			const activity = activityOf(ctx, input?.box);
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
	snapshot: authedProcedure
		.input(ActivityBoxInput.optional())
		.query(({ ctx, input }) => activityOf(ctx, input?.box).snapshot()),

	/** One series over a range, oldest first; the tier that answers depends on the range. */
	history: authedProcedure
		.input(ActivityHistoryQuery)
		.query(({ ctx, input: { box, ...input } }) =>
			activityOf(ctx, box).history(input),
		),

	/** Every series of a kind over a short range: the sparklines of a table. */
	series: authedProcedure
		.input(ActivitySeriesQuery)
		.query(({ ctx, input: { box, ...input } }) =>
			activityOf(ctx, box).series(input),
		),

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
	system: authedProcedure
		.input(ActivityBoxInput.optional())
		.query(({ ctx, input }) => activityOf(ctx, input?.box).system()),

	/** The events timeline, newest first; a subject narrows it to one stack, machine or container. */
	events: authedProcedure
		.input(ActivityEventsQuery)
		.query(({ ctx, input: { box, ...input } }) =>
			activityOf(ctx, box).listEvents(input),
		),

	/**
	 * The Hardware tab: per-thread CPU, temperature, power, GPU, memory, disks, NFS and TCP. All reads. The sources that did not
	 * answer are explained in `facts.sources` with fixed sentences; nothing the helper or the kernel wrote reaches the client.
	 */
	hardware: router({
		/** The newest reading first (once there is one), then one per round. Sampling speeds up to 5 s while this is open. */
		live: authedProcedure
			.input(ActivityBoxInput.optional())
			.subscription(async function* ({ ctx, input, signal }) {
				const activity = activityOf(ctx, input?.box);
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
			.input(HardwareSeriesQuery)
			.query(({ ctx, input: { box, ...input } }) =>
				activityOf(ctx, box).hardwareSeries(input),
			),

		/** The power profile, the CPU model, and why a source has no numbers. */
		facts: authedProcedure
			.input(ActivityBoxInput.optional())
			.query(({ ctx, input }) => activityOf(ctx, input?.box).hardwareFacts()),
	}),
});
