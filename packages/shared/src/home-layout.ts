import { z } from "zod";

/**
 * The Overview's customisable grid: what the owner placed, per width class (spec 2026-12-15 section 7). The grid itself (columns,
 * reflow, sizes) lives in the web app; this is the stored shape and the rules every reader and writer shares.
 */

/** The tiles of the base set (the default layout). */
export const BASE_TILE_KINDS = [
	"cpu",
	"memory",
	"disk-io",
	"network",
	"machines",
	"stacks",
	"backups",
	"disks",
	"reachability",
	"recent-events",
] as const;

/** The tiles the gallery adds (spec 2026-12-15 section 7), in the order the gallery lists them. */
export const GALLERY_TILE_KINDS = [
	"top-processes",
	"top-containers",
	"hardware",
	"speed-test",
	"network-devices",
	"updates",
	"published-apps",
	"sessions",
	"tailscale",
	"notes",
	"today",
	"drop",
	"assistant",
	"quick-actions",
	"web-apps",
	"system-info",
	"clock",
	"network-globe",
	"connections",
	"traffic",
	"top-talkers",
] as const;

export const TileKind = z.enum([...BASE_TILE_KINDS, ...GALLERY_TILE_KINDS]);
export type TileKind = z.infer<typeof TileKind>;

/** `<columns>x<rows>`; "row" is the whole row (every column) and one row high. */
export const TileSize = z.enum(["1x1", "2x1", "1x2", "2x2", "row"]);
export type TileSize = z.infer<typeof TileSize>;

/** Desktop is 4 columns, medium 3, phone 2 (the 1-column case shows the phone layout in reading order). */
export const WidthClass = z.enum(["desktop", "medium", "phone"]);
export type WidthClass = z.infer<typeof WidthClass>;

export const WIDTH_CLASS_COLUMNS: Record<WidthClass, number> = {
	desktop: 4,
	medium: 3,
	phone: 2,
};

export const MAX_PLACEMENTS = 60;
/** What a tile's own settings (which note, which actions) may take: 2 KB of JSON. */
export const MAX_TILE_CONFIG_BYTES = 2048;

export const TileConfig = z
	.record(z.string(), z.unknown())
	.refine(
		(value) =>
			new TextEncoder().encode(JSON.stringify(value)).length <=
			MAX_TILE_CONFIG_BYTES,
		{
			message: "A tile's settings are too large",
		},
	);
export type TileConfig = z.infer<typeof TileConfig>;

export const HomePlacement = z.object({
	/** Unique in a layout; the owner's tiles are told apart by it (two CPU tiles are two ids). */
	id: z.string().regex(/^[a-z0-9-]{1,40}$/),
	kind: TileKind,
	/** Top-left cell. */
	x: z.number().int().min(0).max(7),
	y: z.number().int().min(0).max(999),
	size: TileSize,
	config: TileConfig.optional(),
});
export type HomePlacement = z.infer<typeof HomePlacement>;

export const ClassLayout = z.object({
	placements: z.array(HomePlacement).max(MAX_PLACEMENTS),
});
export type ClassLayout = z.infer<typeof ClassLayout>;

/** A class the owner never edited has no entry: the app shows its default layout. */
export const HomeLayout = z.object({
	version: z.literal(1),
	classes: z.object({
		desktop: ClassLayout.optional(),
		medium: ClassLayout.optional(),
		phone: ClassLayout.optional(),
	}),
});
export type HomeLayout = z.infer<typeof HomeLayout>;

export const HomeLayoutSetInput = z.object({
	widthClass: WidthClass,
	placements: z.array(HomePlacement).max(MAX_PLACEMENTS),
});
export type HomeLayoutSetInput = z.infer<typeof HomeLayoutSetInput>;

export const HomeLayoutResetInput = z.object({ widthClass: WidthClass });
export type HomeLayoutResetInput = z.infer<typeof HomeLayoutResetInput>;

export const emptyHomeLayout = (): HomeLayout => ({ version: 1, classes: {} });

/**
 * Reads a stored value. Placements that do not validate (a kind from another version, a bad id, a size that is no size) are
 * dropped one by one, a repeated id keeps its first, the rest is kept; a value that is not a layout at all reads as empty.
 */
export function lenientHomeLayout(value: unknown): HomeLayout {
	const out = emptyHomeLayout();
	if (typeof value !== "object" || value === null) return out;
	const classes = (value as { classes?: unknown }).classes;
	if (typeof classes !== "object" || classes === null) return out;
	for (const widthClass of WidthClass.options) {
		const entry = (classes as Record<string, unknown>)[widthClass];
		const list =
			typeof entry === "object" && entry !== null
				? (entry as { placements?: unknown }).placements
				: undefined;
		if (!Array.isArray(list)) continue;
		const seen = new Set<string>();
		const placements: HomePlacement[] = [];
		for (const item of list) {
			const parsed = HomePlacement.safeParse(item);
			if (!parsed.success || seen.has(parsed.data.id)) continue;
			seen.add(parsed.data.id);
			placements.push(parsed.data);
			if (placements.length === MAX_PLACEMENTS) break;
		}
		out.classes[widthClass] = { placements };
	}
	return out;
}
