import { z } from "zod";

/**
 * The Overview's customisable grid: what the owner placed, per width class (spec 2026-12-15 section 7). The grid itself (columns,
 * reflow, sizes) lives in the web app; this is the stored shape and the rules every reader and writer shares.
 */

/** The tiles of the base set (the default layout). */
export const BASE_TILE_KINDS = [
	"attention",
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

/**
 * A shape a tile can draw, `<tiles wide>x<rows>`; "row" is the whole row and one row high. How many columns of the grid a tile
 * width takes depends on the class (`TILE_UNIT`).
 */
export const TileSize = z.enum(["1x1", "2x1", "1x2", "2x2", "row"]);
export type TileSize = z.infer<typeof TileSize>;

/** What a placement takes in the grid: `<columns>x<rows>` in the columns of its class, or "row" (every column, one row). */
export type PlacementSize = "row" | `${number}x${1 | 2}`;
const PLACEMENT_SIZE = /^(?:row|(?:[1-9]|1[0-2])x[12])$/;
export const PlacementSize = z.custom<PlacementSize>(
	(value) => typeof value === "string" && PLACEMENT_SIZE.test(value),
	{ message: "Not a tile size" },
);

/** Desktop is 12 columns, medium 9, phone 2 (the 1-column case shows the phone layout in reading order). */
export const WidthClass = z.enum(["desktop", "medium", "phone"]);
export type WidthClass = z.infer<typeof WidthClass>;

export const WIDTH_CLASS_COLUMNS: Record<WidthClass, number> = {
	desktop: 12,
	medium: 9,
	phone: 2,
};

/** The columns of one tile width: desktop has 4 tiles of 3 columns side by side, medium 3, the phone 2 of one column. */
export const TILE_UNIT: Record<WidthClass, number> = {
	desktop: 3,
	medium: 3,
	phone: 1,
};

/** The columns a placement size is wide. */
const widthOf = (widthClass: WidthClass, size: PlacementSize): number =>
	size === "row"
		? WIDTH_CLASS_COLUMNS[widthClass]
		: Number(size.slice(0, size.indexOf("x")));

/** A shape of a tile as the size it takes in the grid of a class. */
export function placementSize(
	shape: TileSize,
	widthClass: WidthClass,
): PlacementSize {
	if (shape === "row") return "row";
	const [w, h] = shape.split("x").map(Number) as [number, 1 | 2];
	return `${w * TILE_UNIT[widthClass]}x${h}`;
}

/** Whether a placement ends inside the columns of its class. */
export const fitsGrid = (
	widthClass: WidthClass,
	placement: { x: number; size: PlacementSize },
): boolean =>
	placement.x + widthOf(widthClass, placement.size) <=
	WIDTH_CLASS_COLUMNS[widthClass];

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
	x: z.number().int().min(0).max(11),
	y: z.number().int().min(0).max(999),
	size: PlacementSize,
	config: TileConfig.optional(),
});
export type HomePlacement = z.infer<typeof HomePlacement>;

/**
 * The version of a stored layout. 1 counted 4, 3 and 2 columns and knew only the shapes of `TileSize`; 2 counts 12, 9 and 2.
 */
export const HOME_LAYOUT_VERSION = 2;

/** A placement as version 1 stored it. */
const OldPlacement = HomePlacement.extend({
	x: z.number().int().min(0).max(7),
	size: TileSize,
});

export const ClassLayout = z.object({
	placements: z.array(HomePlacement).max(MAX_PLACEMENTS),
});
export type ClassLayout = z.infer<typeof ClassLayout>;

/** A class the owner never edited has no entry: the app shows its default layout. */
export const HomeLayout = z.object({
	version: z.literal(HOME_LAYOUT_VERSION),
	classes: z.object({
		desktop: ClassLayout.optional(),
		medium: ClassLayout.optional(),
		phone: ClassLayout.optional(),
	}),
});
export type HomeLayout = z.infer<typeof HomeLayout>;

/**
 * The layout version the sender counts its columns in. A page opened before an update sends none; the server refuses its
 * changes, so its old positions never overwrite converted ones and it never resets a layout it cannot show.
 */
const sentVersion = z.number().int().optional();

export const HomeLayoutSetInput = z.object({
	version: sentVersion,
	widthClass: WidthClass,
	placements: z.array(HomePlacement).max(MAX_PLACEMENTS),
});
export type HomeLayoutSetInput = z.infer<typeof HomeLayoutSetInput>;

export const HomeLayoutResetInput = z.object({
	version: sentVersion,
	widthClass: WidthClass,
});
export type HomeLayoutResetInput = z.infer<typeof HomeLayoutResetInput>;

export const emptyHomeLayout = (): HomeLayout => ({
	version: HOME_LAYOUT_VERSION,
	classes: {},
});

/** A placement pulled inside the columns of its class (narrower if it is wider than all of them). */
function fit(widthClass: WidthClass, placement: HomePlacement): HomePlacement {
	const columns = WIDTH_CLASS_COLUMNS[widthClass];
	const size: PlacementSize =
		widthOf(widthClass, placement.size) > columns
			? `${columns}x${placement.size.endsWith("2") ? 2 : 1}`
			: placement.size;
	const x = Math.min(placement.x, columns - widthOf(widthClass, size));
	return { ...placement, x, size };
}

/** Version 1 placements of a class in today's columns: each tile keeps the place and the size it was drawn with. */
export function upgradeHomeClass(
	widthClass: WidthClass,
	placements: readonly z.infer<typeof OldPlacement>[],
): HomePlacement[] {
	return placements.map((p) =>
		fit(widthClass, {
			...p,
			x: p.x * TILE_UNIT[widthClass],
			size: placementSize(p.size, widthClass),
		}),
	);
}

/**
 * "Needs attention" on top of a class that does not have it: the whole first row, everything else a row down. It was a fixed part
 * of the status line until it became a tile, so a layout from before and the default carry it; a class of today without it is one
 * the owner hid it in.
 */
export function withAttention(
	placements: readonly HomePlacement[],
): HomePlacement[] {
	if (
		placements.length >= MAX_PLACEMENTS ||
		placements.some((p) => p.kind === "attention" || p.id === "attention")
	)
		return [...placements];
	return [
		{ id: "attention", kind: "attention", x: 0, y: 0, size: "row" },
		...placements.map((p) => ({ ...p, y: Math.min(999, p.y + 1) })),
	];
}

/** One stored placement of a layout of `version`, in today's columns; null when it is not one. */
function readPlacement(
	version: number,
	widthClass: WidthClass,
	item: unknown,
): HomePlacement | null {
	if (version === 1) {
		const old = OldPlacement.safeParse(item);
		return old.success
			? (upgradeHomeClass(widthClass, [old.data])[0] ?? null)
			: null;
	}
	const parsed = HomePlacement.safeParse(item);
	return parsed.success ? fit(widthClass, parsed.data) : null;
}

/**
 * Reads a stored value, converting a version 1 layout (or one without a version) on the way. Placements that do not validate (a
 * kind from another version, a bad id, a size that is no size) are dropped one by one, a repeated id keeps its first, the rest
 * is kept and always fits its grid; a value that is not a layout, or one of a version this build does not know, reads as empty.
 */
export function lenientHomeLayout(value: unknown): HomeLayout {
	const out = emptyHomeLayout();
	if (typeof value !== "object" || value === null) return out;
	const version = (value as { version?: unknown }).version ?? 1;
	if (version !== 1 && version !== HOME_LAYOUT_VERSION) return out;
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
			const placement = readPlacement(version, widthClass, item);
			if (!placement || seen.has(placement.id)) continue;
			seen.add(placement.id);
			placements.push(placement);
			if (placements.length === MAX_PLACEMENTS) break;
		}
		out.classes[widthClass] = {
			placements: version === 1 ? withAttention(placements) : placements,
		};
	}
	return out;
}
