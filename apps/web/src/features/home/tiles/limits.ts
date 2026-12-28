import type { TileKind, TileSize } from "@neo/shared";

/**
 * The narrowest a tile kind reads well, in columns of the 12 or 9 column grid (three are one tile width). A new kind has to
 * name its own.
 */
export const MIN_COLUMNS: Record<TileKind, number> = {
	attention: 4,
	cpu: 2,
	memory: 2,
	"disk-io": 2,
	network: 2,
	disks: 4,
	hardware: 2,
	"system-info": 3,
	clock: 2,
	"top-processes": 3,
	machines: 3,
	stacks: 3,
	"top-containers": 3,
	"published-apps": 3,
	reachability: 3,
	"network-devices": 3,
	tailscale: 3,
	"speed-test": 3,
	"network-globe": 6,
	connections: 4,
	traffic: 4,
	"top-talkers": 3,
	backups: 3,
	updates: 2,
	sessions: 3,
	"recent-events": 4,
	notes: 3,
	today: 3,
	drop: 2,
	assistant: 4,
	"quick-actions": 4,
	"web-apps": 4,
};

export type Limits = {
	/** The fewest columns at one row; null when the tile has no drawing of one row (but perhaps of the whole row). */
	short: number | null;
	/** The fewest columns at two rows; null when the tile has no drawing of two rows. */
	tall: number | null;
	/** Whether the tile has a drawing of its own for the whole row. */
	row: boolean;
};

/**
 * The smallest width of a tile at each height, from the drawings it has: a tile with only a wide drawing needs at least four
 * columns, and one that already draws one tile wide at two rows keeps that.
 */
export function tileLimits(tile: {
	kind: TileKind;
	sizes: readonly TileSize[];
}): Limits {
	const least = MIN_COLUMNS[tile.kind];
	const has = (size: TileSize) => tile.sizes.includes(size);
	const wide = Math.max(least, 4);
	return {
		short: has("1x1") ? least : has("2x1") ? wide : null,
		tall: has("1x2") ? Math.min(least, 3) : has("2x2") ? wide : null,
		row: has("row"),
	};
}
