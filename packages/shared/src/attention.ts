import { z } from "zod";

/** One thing on the Home screen that needs the owner: a pool short of room, a paused or crashed machine. */
export const AttentionItem = z.object({
	/** Stable per cause (`pool-below-reserve`, `paused-ioerror:<machine>`): the client keys its list on it. */
	id: z.string().min(1).max(200),
	level: z.enum(["warn", "error"]),
	title: z.string().min(1).max(300),
	detail: z.string().max(500),
	/**
	 * A client route that shows the cause, or null. The queries allowed are the Network app's `?filter=new` and the Backups app's
	 * `?filter=(never|failed|overdue|incomplete|off)` (on `/backups` paths only).
	 */
	href: z
		.string()
		.regex(
			/^\/(?!\/)[A-Za-z0-9/_.~%-]*(\?filter=(new|never|failed|overdue|incomplete|off))?$/,
		)
		.refine(
			(value) =>
				!/\?filter=(never|failed|overdue|incomplete|off)$/.test(value) ||
				/^\/backups(\/[^?]*)?\?/.test(value),
			{ message: "the backup filters belong to /backups" },
		)
		.nullable(),
	/**
	 * A button the card shows besides "Open": `reboot` opens the host's reboot confirmation (the one of Settings > Updates) and is
	 * on the item of an auto-update that waits for a reboot while the state lock is configured; `settle-move` opens "Settle this move"
	 * on the item `machine-move:<uuid>` of a move that cannot finish by itself.
	 */
	action: z.enum(["reboot", "settle-move"]).optional(),
});
export type AttentionItem = z.infer<typeof AttentionItem>;
