import { z } from "zod";

// The colours the owner can give a computer: a box, a saved ssh server. A module of its own, so that the terminal's schemas can
// use them without the box protocol.

export const BOX_COLORS = [
	"blue",
	"green",
	"amber",
	"red",
	"violet",
	"teal",
	"pink",
	"gray",
] as const;
export const BoxColor = z.enum(BOX_COLORS);
export type BoxColor = z.infer<typeof BoxColor>;
