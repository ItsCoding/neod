import {
	type TileKind,
	type TileSize,
	upgradeHomeClass,
	type WidthClass,
	withAttention,
} from "@neo/shared";
import { type Placement, toColumns } from "./engine";

type Default = {
	id: string;
	kind: TileKind;
	x: number;
	y: number;
	size: TileSize;
};

/**
 * The default layout of the Overview (spec section 4): the fixed dashboard, counted in tiles (four side by side on a wide window,
 * three on a middle one, two on a phone). `defaultLayout` turns tiles into grid columns.
 */
const DESKTOP: Default[] = [
	{ id: "cpu", kind: "cpu", x: 0, y: 0, size: "1x1" },
	{ id: "memory", kind: "memory", x: 1, y: 0, size: "1x1" },
	{ id: "disk-io", kind: "disk-io", x: 2, y: 0, size: "1x1" },
	{ id: "network", kind: "network", x: 3, y: 0, size: "1x1" },
	{ id: "machines", kind: "machines", x: 0, y: 1, size: "1x1" },
	{ id: "stacks", kind: "stacks", x: 1, y: 1, size: "1x1" },
	{ id: "backups", kind: "backups", x: 2, y: 1, size: "1x1" },
	{ id: "reachability", kind: "reachability", x: 3, y: 1, size: "1x1" },
	{ id: "disks", kind: "disks", x: 0, y: 2, size: "2x1" },
	{ id: "recent-events", kind: "recent-events", x: 2, y: 2, size: "2x1" },
];

const TILES_WIDE: Record<WidthClass, number> = {
	desktop: 4,
	medium: 3,
	phone: 2,
};

/**
 * The layout a class shows until the owner edits it: "Needs attention" across the top, then the dashboard; medium and phone are
 * the desktop order flowed into fewer tiles.
 */
export function defaultLayout(widthClass: WidthClass): Placement[] {
	const flowed =
		widthClass === "desktop"
			? DESKTOP
			: // flowed while still counted in tiles: a size in tiles reads as a size in columns of the same number
				(toColumns(DESKTOP, TILES_WIDE[widthClass]) as Default[]);
	return withAttention(upgradeHomeClass(widthClass, flowed));
}

const ID = /^[a-z0-9-]{1,40}$/;

/** An id for a new tile of `kind` that no tile of the layout has: the kind itself, then `kind-2`, `kind-3`... */
export function newTileId(
	kind: TileKind,
	layout: readonly Placement[],
): string {
	const taken = new Set(layout.map((p) => p.id));
	if (!taken.has(kind)) return kind;
	for (let n = 2; ; n += 1) {
		const id = `${kind}-${n}`.slice(0, 40);
		if (ID.test(id) && !taken.has(id)) return id;
	}
}
