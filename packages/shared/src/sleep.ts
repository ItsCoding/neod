import { z } from "zod";

// Sleep when idle (scale-to-zero spec, 2026-11-22; stacks).

export const SleepState = z.enum([
	"awake",
	/** Going to sleep: the routes already point at the waker. */
	"sleeping",
	"asleep",
	"waking",
	/** Stopped by somebody else: left alone until it runs again. */
	"stopped",
]);
export type SleepState = z.infer<typeof SleepState>;

/** Who may wake a sleeping stack through one of its URLs. */
export const SleepWakePolicy = z.enum(["auto", "browser", "click", "never"]);
export type SleepWakePolicy = z.infer<typeof SleepWakePolicy>;

export const SLEEP_IDLE_MINUTES = [10, 30, 60, 180] as const;

/** An exact request path: nothing a gateway matcher reads as a wildcard or a placeholder. */
const SleepPath = z
	.string()
	.max(200)
	.regex(/^\/[a-zA-Z0-9._~/-]*$/);

export const SleepSettings = z.strictObject({
	idleMinutes: z.union([
		z.literal(10),
		z.literal(30),
		z.literal(60),
		z.literal(180),
	]),
	/** `stop` frees the memory; `pause` keeps it and wakes at once. */
	mode: z.enum(["stop", "pause"]),
	readyPath: SleepPath,
	/** Seconds the app has to answer after its containers started. */
	readyTimeout: z.number().int().min(5).max(600),
	ignorePaths: z.array(SleepPath).max(32),
	policies: z.record(z.string().max(64), SleepWakePolicy),
});
export type SleepSettings = z.infer<typeof SleepSettings>;

/** What the stack lists show of it. */
export const StackSleepBadge = z.object({
	state: SleepState,
	since: z.number().int(),
	/** The last wake failed; the next request tries again. */
	failed: z.boolean(),
	/** Refused wakes within the last hour: something keeps asking. */
	wakingTooOften: z.boolean(),
	/** Sleep cannot work as it should (no port for the access log): stacks are not put to sleep. */
	problem: z.boolean().optional(),
});
export type StackSleepBadge = z.infer<typeof StackSleepBadge>;
