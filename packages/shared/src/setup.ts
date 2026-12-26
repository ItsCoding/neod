// "Finish setting up": the steps a new server still has ahead of it. Whether a step is done is never stored: the page asks
// the server each time. Stored is only what the owner said about it: skipped, or the whole list hidden.

import { z } from "zod";

export const CHECKLIST_IDS = [
	"security-updates",
	"names",
	"tailscale",
	"push",
	"second-factor",
	"cloudflare",
	"nas",
	"backups",
] as const;
export const ChecklistId = z.enum(CHECKLIST_IDS);
export type ChecklistId = z.infer<typeof ChecklistId>;

/** Recommended steps are counted and can be skipped; optional ones only stand under "More to set up". */
export type ChecklistTier = "recommended" | "optional";

export const CHECKLIST_ITEMS: readonly {
	id: ChecklistId;
	tier: ChecklistTier;
}[] = CHECKLIST_IDS.map((id) => ({
	id,
	tier:
		id === "cloudflare" || id === "nas" || id === "backups"
			? "optional"
			: "recommended",
}));

export const ChecklistState = z.strictObject({
	skipped: z.array(ChecklistId),
	/** Until "Run setup again" (Settings > Advanced). */
	hidden: z.boolean(),
});
export type ChecklistState = z.infer<typeof ChecklistState>;

/** One change at a time, so that two open pages do not overwrite each other's. */
export const ChecklistChange = z.union([
	z.strictObject({ skip: ChecklistId }),
	z.strictObject({ unskip: ChecklistId }),
	z.strictObject({ hide: z.literal(true) }),
	/** "Run setup again": the list shows again and nothing of it is skipped. It changes nothing else. */
	z.strictObject({ restart: z.literal(true) }),
]);
export type ChecklistChange = z.infer<typeof ChecklistChange>;
