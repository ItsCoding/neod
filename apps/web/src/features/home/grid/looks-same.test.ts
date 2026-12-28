import {
	TileKind,
	type TileSize,
	upgradeHomeClass,
	type WidthClass,
} from "@neo/shared";
import { describe, expect, it } from "vitest";
import { tileDef } from "../tiles/registry";
import { defaultLayout } from "./defaults";
import {
	boxOf,
	columnsFor,
	columnsOfClass,
	normalize,
	type Placement,
	shapeOf,
	supported,
} from "./engine";
import { GAP, ROW_HEIGHT } from "./metrics";

/**
 * The grid used to have 4, 3 and 2 columns and counted a tile's size in them. It now has 12, 9 and 2. A layout saved before must
 * look the same: every tile in the same pixel box, drawing the same shape.
 */
type Old = {
	id: string;
	kind: TileKind;
	x: number;
	y: number;
	size: TileSize;
};

const OLD_COLUMNS: Record<WidthClass, number> = {
	desktop: 4,
	medium: 3,
	phone: 2,
};

const colWidth = (grid: number, columns: number) =>
	(grid - (columns - 1) * GAP) / columns;

/** The box the released grid drew for a placement in a grid of `columns` columns and `grid` pixels. */
function oldBox(p: Old, columns: number, grid: number) {
	const [wide, high] =
		p.size === "row"
			? [columns, 1]
			: (p.size.split("x").map(Number) as [number, number]);
	const w = Math.min(wide, columns);
	const x = Math.max(0, Math.min(p.x, columns - w));
	const col = colWidth(grid, columns);
	return {
		left: x * (col + GAP),
		top: p.y * (ROW_HEIGHT + GAP),
		width: w * col + (w - 1) * GAP,
		height: high * ROW_HEIGHT + (high - 1) * GAP,
	};
}

const newBox = (p: Placement, columns: number, grid: number) =>
	boxOf(p, columns, colWidth(grid, columns), ROW_HEIGHT, GAP);

const rounded = (box: ReturnType<typeof oldBox>) =>
	Object.fromEntries(
		Object.entries(box).map(([k, v]) => [k, Math.round(v * 1000) / 1000]),
	);

/** A grid width at which the Overview shows this class. */
const GRID: Record<WidthClass, number[]> = {
	desktop: [1100, 1417],
	medium: [760, 1099],
	phone: [340, 759],
};

describe("a layout from before looks the same after the columns changed", () => {
	// no release has taken a size away from a tile, so these are all the sizes a saved layout can hold
	for (const widthClass of ["desktop", "medium", "phone"] as const)
		it(`${widthClass}: every tile kind, every size it has, every old column`, () => {
			const oldColumns = OLD_COLUMNS[widthClass];
			const columns = columnsOfClass(widthClass);
			let checked = 0;
			let expected = 0;
			for (const kind of TileKind.options) {
				const def = tileDef(kind);
				expect(def, kind).toBeDefined();
				if (!def) continue;
				expected += def.sizes.length * oldColumns;
				for (const size of def.sizes)
					for (let x = 0; x < oldColumns; x += 1) {
						// one tile alone rises to the top row when the grid draws it
						const old: Old = { id: "t", kind, x, y: 0, size };
						const [converted] = upgradeHomeClass(widthClass, [old]);
						if (!converted) throw new Error("lost a tile");
						// as the grid draws a stored tile: at a size it has, then inside its columns
						const [shown] = normalize(
							[supported(converted, def, columns)],
							columns,
						);
						if (!shown) throw new Error("lost a tile");
						for (const grid of GRID[widthClass]) {
							expect(columnsFor(grid)).toBe(columns);
							expect(
								rounded(newBox(shown, columns, grid)),
								`${kind} ${size} at ${x}`,
							).toEqual(rounded(oldBox(old, oldColumns, grid)));
						}
						expect(shapeOf(def, shown.size, columns)).toBe(size);
						checked += 1;
					}
			}
			expect(checked).toBe(expected);
		});

	it("a window too narrow for two columns still shows the phone layout in one", () => {
		for (const kind of TileKind.options) {
			const def = tileDef(kind);
			if (!def) continue;
			for (const size of def.sizes) {
				const [converted] = upgradeHomeClass("phone", [
					{ id: "t", kind, x: 0, y: 0, size },
				]);
				if (!converted) throw new Error("lost a tile");
				const shown = supported(converted, def, 1);
				expect(shapeOf(def, shown.size, 1)).toBe(size);
				expect(newBox(shown, 1, 300).width).toBe(300);
			}
		}
	});

	// the default layouts of the released grid, cell by cell
	const at = (
		kind: TileKind,
		x: number,
		y: number,
		size: TileSize = "1x1",
	): Old => ({ id: kind, kind, x, y, size });
	const DEFAULTS: Record<WidthClass, Old[]> = {
		desktop: [
			at("cpu", 0, 0),
			at("memory", 1, 0),
			at("disk-io", 2, 0),
			at("network", 3, 0),
			at("machines", 0, 1),
			at("stacks", 1, 1),
			at("backups", 2, 1),
			at("reachability", 3, 1),
			at("disks", 0, 2, "2x1"),
			at("recent-events", 2, 2, "2x1"),
		],
		medium: [
			at("cpu", 0, 0),
			at("memory", 1, 0),
			at("disk-io", 2, 0),
			at("network", 0, 1),
			at("machines", 1, 1),
			at("stacks", 2, 1),
			at("backups", 0, 2),
			at("reachability", 1, 2),
			at("disks", 0, 3, "2x1"),
			at("recent-events", 0, 4, "2x1"),
		],
		phone: [
			at("cpu", 0, 0),
			at("memory", 1, 0),
			at("disk-io", 0, 1),
			at("network", 1, 1),
			at("machines", 0, 2),
			at("stacks", 1, 2),
			at("backups", 0, 3),
			at("reachability", 1, 3),
			at("disks", 0, 4, "2x1"),
			at("recent-events", 0, 5, "2x1"),
		],
	};

	for (const widthClass of ["desktop", "medium", "phone"] as const)
		it(`${widthClass}: the default layout is where it was`, () => {
			const columns = columnsOfClass(widthClass);
			const grid = GRID[widthClass][0] ?? 0;
			// "Needs attention" is new across the top; everything under it is one row lower than it was
			const [top, ...rest] = defaultLayout(widthClass);
			expect(top).toMatchObject({ kind: "attention", x: 0, y: 0, size: "row" });
			const now = rest.map((p) => ({ ...p, y: p.y - 1 }));
			const before = DEFAULTS[widthClass];
			expect(now.map((p) => p.id)).toEqual(before.map((p) => p.id));
			expect(now.map((p) => rounded(newBox(p, columns, grid)))).toEqual(
				before.map((p) => rounded(oldBox(p, OLD_COLUMNS[widthClass], grid))),
			);
		});
});
