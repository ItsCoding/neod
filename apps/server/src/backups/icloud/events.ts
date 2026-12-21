import { ICloudErrorCode, ICloudNote } from "@neo/shared";
import { z } from "zod";

// What the worker says, one JSON object per line (`apps/server/icloud/report.py`). `tests/icloud-worker/events.jsonl` holds one
// of each, written by the worker's own tests and read by the test next to this file.

const Count = z.number().int().nonnegative();

/** A code this build does not know is shown as "something unexpected". */
const Code = z
	.string()
	.transform((code) => ICloudErrorCode.catch("internal").parse(code));

const Totals = z.object({
	checked: Count,
	downloaded: Count,
	bytes: Count,
	skipped: Count,
	items: Count,
});
export type WorkerTotals = z.infer<typeof Totals>;

export const WorkerEvent = z.discriminatedUnion("event", [
	z.object({ event: z.literal("stage"), name: z.string().max(40) }),
	z.object({
		event: z.literal("code"),
		method: z.string().max(40),
		left: Count,
	}),
	z.object({
		event: z.literal("code-rejected"),
		resent: z.boolean(),
		left: Count,
	}),
	z.object({ event: z.literal("signed-in") }),
	Totals.extend({
		event: z.literal("progress"),
		total: Count.nullable(),
		/** The Drive folder or the month of photos the worker is on; older workers do not say. */
		where: z.string().max(300).nullable().optional(),
	}),
	z.object({ event: z.literal("log"), message: z.string().max(1000) }),
	z.object({
		event: z.literal("skipped"),
		path: z.string(),
		reason: Code,
		detail: z.string().optional(),
	}),
	z.object({
		event: z.literal("drive-folders"),
		names: z.array(z.string()),
	}),
	z.object({
		event: z.literal("probe"),
		sharedLibrary: z.boolean().nullable(),
		sharedAlbums: Count.nullable(),
	}),
	z.object({
		event: z.literal("archive"),
		initialised: z.boolean(),
		/** The folder of Drive or of Photos (absent: the one legacy folder). */
		part: z.enum(["drive", "photos"]).optional(),
	}),
	z.object({
		event: z.literal("done"),
		totals: Totals.optional(),
		versionsBytes: Count.optional(),
		notes: z.array(z.string()).optional(),
		/** What the archive holds (`summary.ts` reads it); anything, so that a surprise in it never costs the `done`. */
		summary: z.unknown().optional(),
	}),
	z.object({ event: z.literal("immich-done"), pending: Count }),
	z.object({
		event: z.literal("error"),
		code: Code,
		detail: z.string().max(1000),
	}),
]);
export type WorkerEvent = z.infer<typeof WorkerEvent>;

export const knownNotes = (notes: readonly string[]) =>
	notes.flatMap((note) => {
		const parsed = ICloudNote.safeParse(note);
		return parsed.success ? [parsed.data] : [];
	});

/** The event of a line of the worker's output; null for anything else (a traceback, a library's warning). */
export function parseEvent(line: string): WorkerEvent | null {
	if (!line.startsWith("{") || line.length > 500_000) return null;
	try {
		const parsed = WorkerEvent.safeParse(JSON.parse(line));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}
