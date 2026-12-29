import { z } from "zod";
import { JobId } from "./jobs.js";

/** One thing on the Home screen that needs the owner: a pool short of room, a paused or crashed machine. */
export const AttentionItem = z.object({
	/** Stable per cause (`pool-below-reserve`, `paused-ioerror:<machine>`): the client keys its list on it. */
	id: z.string().min(1).max(200),
	level: z.enum(["warn", "error"]),
	title: z.string().min(1).max(300),
	// room for a reason and the whole commands of a way out: a cut command does harm
	detail: z.string().max(1000),
	/**
	 * A client route that shows the cause, or null. The queries allowed are the Network app's `?filter=new` and the Backups app's
	 * `?filter=(never|failed|overdue|incomplete|off)` (on `/backups` paths only). The only fragments are `#api-tokens` of
	 * `/settings/keys` and `#encryption` of `/settings/sign-in`, the parts of those pages the token and the encryption notices point at.
	 * On `/activity` and `/disk` paths, `/settings/power` and `/settings/logs` also `?box=<id>`: the page with a second box chosen.
	 * `/?approve=<id>` is no page: it opens the popup that answers a waiting browser.
	 */
	href: z
		.string()
		.regex(
			/^(\/\?approve=[A-Za-z0-9-]{1,64}|\/(?!\/)[A-Za-z0-9/_.~%-]*(\?filter=(new|never|failed|overdue|incomplete|off)|\?box=box-[0-9a-f]{8}|#api-tokens|#encryption)?)$/,
		)
		.refine(
			(value) =>
				!value.includes("#") ||
				value === "/settings/keys#api-tokens" ||
				value === "/settings/sign-in#encryption",
			{
				message:
					"a fragment is the API tokens of /settings/keys or the Encryption card of /settings/sign-in",
			},
		)
		.refine(
			(value) =>
				!/\?filter=(never|failed|overdue|incomplete|off)$/.test(value) ||
				/^\/backups(\/[^?]*)?\?/.test(value),
			{ message: "the backup filters belong to /backups" },
		)
		.refine(
			(value) =>
				!value.includes("?box=") ||
				/^\/((activity|disk)(\/[^?]*)?|settings\/(power|logs))\?/.test(value),
			{
				message:
					"a box belongs to /activity, /disk, /settings/power or /settings/logs",
			},
		)
		.nullable(),
	/**
	 * Buttons the card shows besides "Open": `reboot` opens the host's reboot confirmation (the one of Settings > Updates), for an
	 * auto-update that waits for a reboot while the state lock is configured. `settle-move` opens "Settle this move" on the item
	 * `machine-move:<uuid>` of a move that cannot finish by itself. `restore-firmware` is a restore whose UEFI and TPM
	 * state neo left for the owner: "Leave it as it is", and "Put the old state back" where `back` says it fits (each confirmed by
	 * typing the machine's name, see `backups.firmwareChoice`). Absent for every other item.
	 */
	action: z
		.union([
			z.literal("reboot"),
			z.literal("settle-move"),
			z.strictObject({
				kind: z.literal("restore-firmware"),
				jobId: JobId,
				machine: z.string().min(1).max(100),
				back: z.boolean(),
			}),
		])
		.optional(),
});
export type AttentionItem = z.infer<typeof AttentionItem>;

/** What the owner chose for a restore's UEFI and TPM state that neo left as it was (see `AttentionItem.action`). */
export const FirmwareChoiceInput = z.strictObject({
	jobId: JobId,
	choice: z.enum(["leave", "back"]),
	/** The machine's name, typed. */
	confirmName: z.string().min(1).max(100),
});
export type FirmwareChoiceInput = z.infer<typeof FirmwareChoiceInput>;
