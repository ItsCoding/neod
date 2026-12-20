import { z } from "zod";
import { DesktopAppId } from "./desktop-apps.js";
import type { TileKind } from "./home-layout.js";
import { LanMac } from "./lan.js";
import { NoteId } from "./notes.js";

/**
 * What the gallery tiles that need a choice keep in their placement's `config` (spec 2026-12-15 section 7: which note, which actions,
 * which devices, which apps). Each schema is strict and sized so the biggest config stays inside the 2 KB a placement takes
 * (`MAX_TILE_CONFIG_BYTES`); the tile reads its config leniently (a config that does not parse is the tile's default), the
 * configuration sheet writes only what these accept.
 */

/** Which note the Notes tile shows. No note is the list of the recent notes. */
export const NotesTileConfig = z.strictObject({ noteId: NoteId.optional() });
export type NotesTileConfig = z.infer<typeof NotesTileConfig>;

/** The kinds of action a quick action can be (spec: open a page, Back up everything, Check for updates, Run speed test, Wake a device). */
export const QUICK_ACTION_TYPES = [
	"open",
	"backup-all",
	"check-updates",
	"speed-test",
	"wake",
] as const;
export type QuickActionType = (typeof QUICK_ACTION_TYPES)[number];
export const MAX_QUICK_ACTIONS = 6;

/** A page of neo: starts with one slash, no second one (that would be another host), no spaces, no scheme. */
const NeoPath = z
	.string()
	.min(1)
	.max(200)
	.regex(/^\/(?!\/)[^\s\\]*$/, "A page of neod, like /machines");

export const QuickAction = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("open"),
		href: NeoPath,
		label: z.string().trim().min(1).max(40),
	}),
	z.strictObject({ type: z.literal("backup-all") }),
	z.strictObject({ type: z.literal("check-updates") }),
	z.strictObject({ type: z.literal("speed-test") }),
	z.strictObject({ type: z.literal("wake"), mac: LanMac }),
]);
export type QuickAction = z.infer<typeof QuickAction>;

export const QuickActionsTileConfig = z.strictObject({
	actions: z.array(QuickAction).min(1).max(MAX_QUICK_ACTIONS),
});
export type QuickActionsTileConfig = z.infer<typeof QuickActionsTileConfig>;

export const MAX_TILE_DEVICES = 6;
/** The devices the Network devices tile offers Wake for. */
export const NetworkDevicesTileConfig = z.strictObject({
	macs: z.array(LanMac).max(MAX_TILE_DEVICES),
});
export type NetworkDevicesTileConfig = z.infer<typeof NetworkDevicesTileConfig>;

export const MAX_TILE_APPS = 12;
/** The web apps the launcher shows; none chosen is all of them. */
export const WebAppsTileConfig = z.strictObject({
	appIds: z.array(DesktopAppId).max(MAX_TILE_APPS).optional(),
});
export type WebAppsTileConfig = z.infer<typeof WebAppsTileConfig>;

/** The schema of a tile's config, or undefined for a tile that has none. */
export function tileConfigSchema(kind: TileKind): z.ZodType | undefined {
	switch (kind) {
		case "notes":
			return NotesTileConfig;
		case "quick-actions":
			return QuickActionsTileConfig;
		case "network-devices":
			return NetworkDevicesTileConfig;
		case "web-apps":
			return WebAppsTileConfig;
		default:
			return undefined;
	}
}

/** The config of a tile read leniently: what the schema accepts, or undefined (the tile then shows its default). */
export function readTileConfig<T extends z.ZodType>(
	schema: T,
	config: unknown,
): z.infer<T> | undefined {
	const parsed = schema.safeParse(config);
	return parsed.success ? parsed.data : undefined;
}
