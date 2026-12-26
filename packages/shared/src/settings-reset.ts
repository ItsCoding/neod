// Settings > Advanced > Reset settings: the areas that can go back to their defaults, and what the server says about each
// before anything is changed.

import { z } from "zod";

/** In the order they are listed and written. */
export const RESET_AREA_IDS = [
	"appearance",
	"dock",
	"datetime",
	"terminal",
	"updates",
	"changelogs",
	"price",
	"network-checks",
	"notifications",
	"access",
] as const;
export const ResetAreaId = z.enum(RESET_AREA_IDS);
export type ResetAreaId = z.infer<typeof ResetAreaId>;

export const ResetLine = z.strictObject({
	/** "Accent colour: teal → neo". */
	text: z.string(),
	/** It lets in more than before. */
	wider: z.boolean(),
});
export type ResetLine = z.infer<typeof ResetLine>;

export const ResetArea = z.strictObject({
	id: ResetAreaId,
	label: z.string(),
	/** What the area goes back to. */
	goesTo: z.string(),
	/** Whether it is ticked when the list opens. */
	ticked: z.boolean(),
	/** What a reset would change now; empty where it is at its defaults already. */
	lines: z.array(ResetLine),
	/** Why it cannot be reset from here, else null. */
	refusal: z.string().nullable(),
	/** A digest of what the lines only count (the pins), to be sent back with them. */
	seen: z.string().max(64).optional(),
});
export type ResetArea = z.infer<typeof ResetArea>;

export const ResetPreview = z.strictObject({ areas: z.array(ResetArea) });
export type ResetPreview = z.infer<typeof ResetPreview>;

export const ResetApplyInput = z.strictObject({
	areas: z.array(ResetAreaId).min(1).max(RESET_AREA_IDS.length),
	/** The lines of those areas as they were shown. The reset is refused if they are not the ones it would make now. */
	shown: z.array(z.string().max(500)).max(1000),
	/** The `seen` of those areas that have one, checked the same way. */
	seen: z.array(z.string().max(64)).max(RESET_AREA_IDS.length).optional(),
});
export type ResetApplyInput = z.infer<typeof ResetApplyInput>;

export const ResetResult = z.strictObject({ changed: z.array(z.string()) });
export type ResetResult = z.infer<typeof ResetResult>;
