import type { PlacementSize, TileSize } from "@neo/shared";
import { type HomeLayout, lenientHomeLayout } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { defaultLayout } from "./defaults";
import {
	boxOf,
	byReading,
	cellAt,
	columnsFor,
	columnsOfClass,
	compact,
	distinctSizes,
	firstFree,
	gridSize,
	lineRows,
	move,
	nearestSize,
	normalize,
	nudge,
	overlapping,
	type Placement,
	place,
	resize,
	rowsOf,
	sameLayout,
	sizeCells,
	stepSize,
	toColumns,
	widthClassOf,
} from "./engine";
import { nearestRow, rowAt, rowTop } from "./metrics";

const t = (
	id: string,
	x: number,
	y: number,
	size: PlacementSize = "1x1",
): Placement => ({ id, kind: "cpu", x, y, size });

const at = (layout: Placement[], id: string) => {
	const found = layout.find((p) => p.id === id);
	if (!found) throw new Error(`no tile ${id}`);
	return [found.x, found.y];
};
const ids = (layout: Placement[]) =>
	[...layout].sort(byReading).map((p) => p.id);

describe("columns", () => {
	it("follows the width of the window: 12 from 1100, 9 from 760, 2 from 340, 1 below", () => {
		expect([1400, 1100, 1099, 760, 759, 340, 339, 100].map(columnsFor)).toEqual(
			[12, 12, 9, 9, 2, 2, 1, 1],
		);
	});

	it("maps the columns to a width class, 1 column shows the phone layout", () => {
		expect([12, 9, 2, 1].map(widthClassOf)).toEqual([
			"desktop",
			"medium",
			"phone",
			"phone",
		]);
	});

	it("a tile is never wider than the grid, a full row spans every column", () => {
		expect(sizeCells("2x2", 4)).toEqual({ w: 2, h: 2 });
		expect(sizeCells("2x2", 2)).toEqual({ w: 2, h: 2 });
		expect(sizeCells("2x1", 1)).toEqual({ w: 1, h: 1 });
		expect(sizeCells("1x2", 1)).toEqual({ w: 1, h: 2 });
		expect(sizeCells("row", 4)).toEqual({ w: 4, h: 1 });
		expect(sizeCells("row", 2)).toEqual({ w: 2, h: 1 });
		expect(sizeCells("row", 1)).toEqual({ w: 1, h: 1 });
		expect(sizeCells("6x2", 12)).toEqual({ w: 6, h: 2 });
		expect(sizeCells("12x1", 9)).toEqual({ w: 9, h: 1 });
		expect(sizeCells("row", 12)).toEqual({ w: 12, h: 1 });
	});
});

describe("one arrow key press (nudge)", () => {
	const cols = 12;
	const row = [t("a", 0, 0, "3x1"), t("b", 3, 0, "3x1"), t("c", 6, 0, "3x1")];

	it("into the neighbour beside it, the two trade places as a whole", () => {
		const right = nudge(row, cols, "a", 1, 0);
		expect([at(right, "a"), at(right, "b"), at(right, "c")]).toEqual([
			[3, 0],
			[0, 0],
			[6, 0],
		]);
		expect(nudge(right, cols, "a", -1, 0)).toEqual(row);
	});

	it("tiles of different widths trade places inside the columns they covered", () => {
		const two = [t("a", 0, 0, "3x1"), t("w", 3, 0, "6x2")];
		const right = nudge(two, cols, "a", 1, 0);
		expect([at(right, "w"), at(right, "a")]).toEqual([
			[0, 0],
			[6, 0],
		]);
		expect(overlapping(right, cols)).toBe(false);
		expect(nudge(right, cols, "a", -1, 0)).toEqual(two);
	});

	it("into free columns it moves one column", () => {
		const out = nudge(row, cols, "c", 1, 0);
		expect(at(out, "c")).toEqual([7, 0]);
		expect(at(out, "b")).toEqual([3, 0]);
	});

	it("at the edge nothing changes, and an unknown id changes nothing", () => {
		expect(nudge(row, cols, "a", -1, 0)).toEqual(row);
		expect(nudge(row, cols, "nobody", 1, 0)).toBe(row);
	});

	it("up and down it is a move by one row", () => {
		const layout = [t("a", 0, 0, "3x1"), t("b", 0, 1, "3x1")];
		expect(nudge(layout, cols, "a", 0, 1)).toEqual(
			move(layout, cols, "a", { x: 0, y: 1 }),
		);
	});
});

describe("place", () => {
	it("puts a tile in the first free spot", () => {
		const layout = [t("a", 0, 0), t("b", 1, 0, "2x1")];
		const out = place(layout, 4, { id: "c", kind: "cpu", size: "1x1" });
		expect(at(out, "c")).toEqual([3, 0]);
		const full = place(out, 4, { id: "d", kind: "cpu", size: "1x1" });
		expect(at(full, "d")).toEqual([0, 1]);
	});

	it("a wide tile takes the first spot where it fits, not the first free cell", () => {
		const layout = [t("a", 1, 0)];
		const out = place(layout, 4, { id: "w", kind: "cpu", size: "2x1" });
		expect(at(out, "w")).toEqual([2, 0]);
	});

	it("a tile at a given cell pushes the one that is there down", () => {
		const layout = [t("a", 0, 0), t("b", 1, 0)];
		const out = place(
			layout,
			4,
			{ id: "c", kind: "cpu", size: "1x1" },
			{ x: 0, y: 0 },
		);
		expect(at(out, "c")).toEqual([0, 0]);
		expect(at(out, "a")).toEqual([0, 1]);
		expect(at(out, "b")).toEqual([1, 0]);
		expect(overlapping(out, 4)).toBe(false);
	});

	it("firstFree finds the first row with room", () => {
		const layout = [t("a", 0, 0, "row")];
		expect(firstFree(layout, 4, "1x1")).toEqual({ x: 0, y: 1 });
		expect(firstFree([], 3, "row")).toEqual({ x: 0, y: 0 });
	});
});

describe("move", () => {
	const four = [t("a", 0, 0), t("b", 1, 0), t("c", 2, 0), t("d", 3, 0)];

	it("swaps with the one tile it is dropped on", () => {
		const out = move(four, 4, "d", { x: 0, y: 0 });
		expect(at(out, "d")).toEqual([0, 0]);
		expect(at(out, "a")).toEqual([3, 0]);
		expect(at(out, "b")).toEqual([1, 0]);
		expect(at(out, "c")).toEqual([2, 0]);
		expect(overlapping(out, 4)).toBe(false);
	});

	it("pushes the tiles in the way down when they cannot swap, and closes the gaps upwards", () => {
		const layout = [t("a", 0, 0, "2x1"), t("b", 2, 0), t("c", 3, 0)];
		const out = move(layout, 4, "c", { x: 0, y: 0 });
		expect(at(out, "c")).toEqual([0, 0]);
		// a (2 wide) does not fit where c was: it goes down, b stays
		expect(at(out, "a")).toEqual([0, 1]);
		expect(at(out, "b")).toEqual([2, 0]);
		expect(overlapping(out, 4)).toBe(false);
	});

	it("a tile dropped far below comes up to the first row it can sit in", () => {
		const out = move(four, 4, "a", { x: 0, y: 9 });
		expect(at(out, "a")).toEqual([0, 0]);
		expect(rowsOf(out, 4)).toBe(1);
	});

	it("a tile cannot leave the grid sideways", () => {
		const out = move([t("a", 0, 0, "2x1")], 4, "a", { x: 9, y: 0 });
		expect(at(out, "a")).toEqual([2, 0]);
	});

	it("never overlaps, whatever is dragged where (every tile, every cell)", () => {
		const layout = [
			t("a", 0, 0, "2x2"),
			t("b", 2, 0),
			t("c", 3, 0, "1x2"),
			t("d", 2, 1),
			t("e", 0, 2, "row"),
			t("f", 0, 3, "2x1"),
		];
		for (const tile of layout)
			for (let x = 0; x < 4; x += 1)
				for (let y = 0; y < 6; y += 1) {
					const out = move(layout, 4, tile.id, { x, y });
					expect(overlapping(out, 4)).toBe(false);
					expect(out).toHaveLength(layout.length);
					// stable: compacting again changes nothing
					expect(compact(out, 4)).toEqual(out);
				}
	});

	it("an unknown id changes nothing", () => {
		expect(move(four, 4, "zzz", { x: 0, y: 0 })).toBe(four);
	});
});

/** The default layout without "Needs attention" across its top: these cases are about the tiles under it. */
const underAttention = (widthClass: "desktop" | "medium" | "phone") =>
	defaultLayout(widthClass)
		.filter((p) => p.kind !== "attention")
		.map((p) => ({ ...p, y: p.y - 1 }));

describe("move down and across (the default layouts, every width class)", () => {
	const CLASSES = [
		["desktop", 4],
		["medium", 3],
		["phone", 2],
		["phone", 1],
	] as const;
	const layoutOf = (widthClass: "desktop" | "medium" | "phone", cols: number) =>
		toColumns(underAttention(widthClass), cols);

	it("ArrowDown on CPU in the default desktop layout puts CPU in row 1 and Machines in row 0", () => {
		const layout = underAttention("desktop");
		const out = move(layout, 12, "cpu", { x: 0, y: 1 });
		expect(at(out, "cpu")).toEqual([0, 1]);
		expect(at(out, "machines")).toEqual([0, 0]);
		expect(overlapping(out, 12)).toBe(false);
	});

	it("dragging a tile onto the tile below swaps them, onto the tile beside swaps them too", () => {
		const layout = underAttention("desktop");
		const down = move(layout, 12, "network", { x: 9, y: 1 });
		expect(at(down, "network")).toEqual([9, 1]);
		expect(at(down, "reachability")).toEqual([9, 0]);
		const side = move(layout, 12, "cpu", { x: 9, y: 0 });
		expect(at(side, "cpu")).toEqual([9, 0]);
		expect(at(side, "network")).toEqual([0, 0]);
		// nothing else moved and no hole was left
		expect(at(side, "machines")).toEqual([0, 1]);
		expect(rowsOf(side, 12)).toBe(3);
	});

	it("a tile dropped under a full-row tile stays under it, however many holes are above", () => {
		const layout = [
			t("a", 0, 0),
			t("b", 1, 0),
			t("r", 0, 1, "row"),
			t("c", 0, 2),
			t("d", 1, 2),
		];
		// c moved to a free cell right of d, under the row tile: it stays under it
		const down = move(layout, 4, "c", { x: 3, y: 2 });
		expect(at(down, "c")[1]).toBeGreaterThan(at(down, "r")[1] ?? 0);
		// a free cell below the row tile, with a hole in row 0 above it: the tile stays below the row
		const out = move(layout, 4, "a", { x: 3, y: 2 });
		expect(at(out, "a")[1]).toBeGreaterThan(at(out, "r")[1] ?? 0);
		expect(overlapping(out, 4)).toBe(false);
	});

	it("a row tile moves down past the tiles below it", () => {
		const layout = [t("r", 0, 0, "row"), t("a", 0, 1), t("b", 1, 1)];
		const out = move(layout, 4, "r", { x: 0, y: 1 });
		expect(at(out, "r")[1]).toBeGreaterThan(0);
		expect(at(out, "a")[1]).toBeLessThan(at(out, "r")[1] ?? 0);
		expect(overlapping(out, 4)).toBe(false);
	});

	for (const [widthClass, cols] of CLASSES) {
		it(`${cols} columns (${widthClass}): moving a tile onto an occupied cell changes where it is, nothing overlaps, the result is stable`, () => {
			const layout = layoutOf(widthClass, cols);
			for (const tile of layout)
				for (const [dx, dy] of [
					[0, 1],
					[0, -1],
					[1, 0],
					[-1, 0],
				] as const) {
					const { w } = sizeCells(tile.size, cols);
					const to = { x: tile.x + dx, y: tile.y + dy };
					if (to.x < 0 || to.y < 0 || to.x + w > cols) continue;
					const { h } = sizeCells(tile.size, cols);
					const target = { ...to, w, h };
					const occupied = layout.some(
						(o) =>
							o.id !== tile.id &&
							target.x < o.x + sizeCells(o.size, cols).w &&
							o.x < target.x + w &&
							target.y < o.y + sizeCells(o.size, cols).h &&
							o.y < target.y + h,
					);
					if (!occupied) continue;
					const out = move(layout, cols, tile.id, to);
					expect(overlapping(out, cols)).toBe(false);
					expect(compact(out, cols)).toEqual(out);
					expect(out).toHaveLength(layout.length);
					const now = at(out, tile.id);
					expect(now, `${tile.id} ${dx},${dy} at ${cols} columns`).not.toEqual([
						tile.x,
						tile.y,
					]);
				}
		});

		it(`${cols} columns (${widthClass}): ArrowDown on a tile moves it below the tile that was under it`, () => {
			const layout = layoutOf(widthClass, cols);
			const first = layout.find((p) => p.id === "cpu");
			const { w, h } = sizeCells(first?.size ?? "1x1", cols);
			const below = layout.find(
				(o) =>
					o.id !== "cpu" &&
					o.y === (first?.y ?? 0) + h &&
					o.x < (first?.x ?? 0) + w &&
					(first?.x ?? 0) < o.x + sizeCells(o.size, cols).w,
			);
			if (!first || !below) return;
			const out = move(layout, cols, "cpu", { x: first.x, y: first.y + 1 });
			expect(at(out, "cpu")[1]).toBeGreaterThan(first.y);
			expect(at(out, below.id)[1]).toBeLessThan(at(out, "cpu")[1] ?? 0);
		});
	}
});

describe("compact closes gaps without jumping over a tile", () => {
	it("a tile under a full row stays under it", () => {
		const out = compact([t("a", 0, 0), t("r", 0, 1, "row"), t("b", 3, 2)], 4);
		expect(at(out, "b")).toEqual([3, 2]);
		expect(at(out, "a")).toEqual([0, 0]);
	});

	it("closes a gap in a column", () => {
		const out = compact([t("a", 0, 0), t("b", 0, 3)], 4);
		expect(at(out, "b")).toEqual([0, 1]);
	});
});

describe("resize", () => {
	const layout = [t("a", 0, 0), t("b", 1, 0), t("c", 0, 1)];

	it("is refused to a size the tile does not support", () => {
		expect(resize(layout, 4, "a", "2x2", ["1x1", "2x1"])).toBeNull();
		expect(resize(layout, 4, "a", "row", ["1x1"])).toBeNull();
		expect(resize(layout, 4, "nope", "2x1", ["1x1", "2x1"])).toBeNull();
	});

	it("grows a tile and the one beside it makes room", () => {
		const out = resize(layout, 4, "a", "2x1", ["1x1", "2x1"]);
		expect(out).not.toBeNull();
		expect(at(out ?? [], "a")).toEqual([0, 0]);
		expect(overlapping(out ?? [], 4)).toBe(false);
		expect(at(out ?? [], "b")[1]).toBe(1);
	});

	it("shrinking closes the gap", () => {
		const big = [t("a", 0, 0, "2x2"), t("b", 0, 2)];
		const out = resize(big, 4, "a", "1x1", ["1x1", "2x2"]);
		expect(at(out ?? [], "b")).toEqual([0, 1]);
	});

	it("a 2x2 in a 2-column layout fills the width and pushes the rest down", () => {
		const two = [t("a", 0, 0), t("b", 1, 0), t("c", 0, 1)];
		const out = resize(two, 2, "a", "2x2", ["1x1", "2x2"]) ?? [];
		expect(at(out, "a")).toEqual([0, 0]);
		expect(overlapping(out, 2)).toBe(false);
		expect(at(out, "b")).toEqual([1, 2]);
		expect(at(out, "c")).toEqual([0, 2]);
	});

	it("a full row spans every column and the others go below", () => {
		const out = resize(layout, 3, "b", "row", ["1x1", "row"]) ?? [];
		expect(at(out, "b")).toEqual([0, 0]);
		expect(sizeCells("row", 3).w).toBe(3);
		expect(overlapping(out, 3)).toBe(false);
	});
});

describe("nearestSize and distinctSizes", () => {
	it("picks the supported size closest to the box the pointer drew", () => {
		const sizes: TileSize[] = ["1x1", "2x1", "2x2"];
		expect(nearestSize(sizes, 4, 1, 1)).toBe("1x1");
		expect(nearestSize(sizes, 4, 2, 1)).toBe("2x1");
		expect(nearestSize(sizes, 4, 3, 3)).toBe("2x2");
		expect(nearestSize([], 4, 1, 1)).toBeNull();
	});

	it("in one column the 2-wide sizes are the same as the 1-wide ones", () => {
		expect(distinctSizes(["1x1", "2x1", "1x2", "2x2", "row"], 1)).toEqual([
			"1x1",
			"1x2",
		]);
		expect(distinctSizes(["1x1", "2x1", "row"], 2)).toEqual(["1x1", "2x1"]);
	});
});

describe("toColumns", () => {
	const desktop: Placement[] = [
		t("cpu", 0, 0),
		t("mem", 1, 0),
		t("io", 2, 0),
		t("net", 3, 0),
		t("mach", 0, 1),
		t("stack", 1, 1),
		t("back", 2, 1),
		t("reach", 3, 1),
		t("disks", 0, 2, "2x1"),
		t("events", 2, 2, "2x1"),
	];
	const order = desktop.map((p) => p.id);

	it("keeps the reading order from 4 to 3 to 2 to 1 columns", () => {
		for (const cols of [4, 3, 2, 1]) {
			const out = toColumns(desktop, cols);
			expect(ids(out)).toEqual(order);
			expect(overlapping(out, cols)).toBe(false);
			for (const p of out)
				expect(p.x + sizeCells(p.size, cols).w).toBeLessThanOrEqual(cols);
		}
	});

	it("flows tiles into the columns it has", () => {
		const three = toColumns(desktop, 3);
		expect(at(three, "net")).toEqual([0, 1]);
		const one = toColumns(desktop, 1);
		expect(one.every((p) => p.x === 0)).toBe(true);
		expect(one.map((p) => p.y)).toEqual(
			[...one.map((p) => p.y)].sort((a, b) => a - b),
		);
	});

	it("a full row spans all columns and starts a new row", () => {
		const layout = [t("a", 0, 0), t("r", 0, 1, "row"), t("b", 0, 2)];
		const out = toColumns(layout, 3);
		expect(at(out, "r")).toEqual([0, 1]);
		expect(at(out, "b")).toEqual([0, 2]);
	});

	it("a wide tile that does not fit the rest of the row starts the next one, later tiles do not jump ahead of it", () => {
		const layout = [t("a", 0, 0), t("w", 1, 0, "2x1"), t("b", 3, 0)];
		const out = toColumns(layout, 2);
		expect(at(out, "a")).toEqual([0, 0]);
		expect(at(out, "w")).toEqual([0, 1]);
		expect(ids(out)).toEqual(["a", "w", "b"]);
	});

	it("normalize makes a stored layout valid: clamped, no overlap, no gaps", () => {
		const out = normalize([t("a", 7, 5), t("b", 7, 5), t("c", 0, 9, "2x2")], 3);
		expect(overlapping(out, 3)).toBe(false);
		expect(rowsOf(out, 3)).toBeLessThanOrEqual(4);
		for (const p of out)
			expect(p.x + sizeCells(p.size, 3).w).toBeLessThanOrEqual(3);
	});
});

describe("a layout round trip", () => {
	it("survives lenientHomeLayout, and an unknown kind is dropped", () => {
		const layout: HomeLayout = {
			version: 2,
			classes: {
				desktop: { placements: [t("a", 0, 0, "3x1"), t("b", 3, 0, "6x1")] },
			},
		};
		const stored = JSON.parse(JSON.stringify(layout));
		expect(lenientHomeLayout(stored)).toEqual(layout);
		stored.classes.desktop.placements.push({
			id: "z",
			kind: "tile-from-the-future",
			x: 0,
			y: 1,
			size: "1x1",
		});
		expect(lenientHomeLayout(stored)).toEqual(layout);
	});
});

describe("stepSize", () => {
	const sizes: TileSize[] = ["1x1", "2x1", "1x2", "2x2", "row"];
	it("steps along one axis at a time, keeping the other", () => {
		expect(stepSize(sizes, 4, "1x1", 1, 0)).toBe("2x1");
		expect(stepSize(sizes, 4, "1x1", 0, 1)).toBe("1x2");
		expect(stepSize(sizes, 4, "2x2", -1, 0)).toBe("1x2");
		expect(stepSize(sizes, 4, "2x2", 0, -1)).toBe("2x1");
		expect(stepSize(sizes, 4, "2x1", 1, 0)).toBe("row");
	});

	it("is null when there is no size in that direction", () => {
		expect(stepSize(["1x1", "2x1"], 4, "1x1", 0, 1)).toBeNull();
		expect(stepSize(["1x1", "2x1"], 4, "1x1", -1, 0)).toBeNull();
		expect(stepSize(["1x1", "2x1"], 4, "2x1", 1, 0)).toBeNull();
	});
});

describe("pixels and cells", () => {
	it("a tile's box and the cell its corner is nearest to agree", () => {
		const box = boxOf(t("a", 2, 1, "2x1"), 4, 200, 152, 12);
		expect(box).toEqual({ left: 424, top: 164, width: 412, height: 152 });
		expect(cellAt(box.left + 20, box.top - 30, 200, 152, 12)).toEqual({
			x: 2,
			y: 1,
		});
		expect(cellAt(-50, -50, 200, 152, 12)).toEqual({ x: 0, y: 0 });
		expect(cellAt(212 * 3 - 10, 0, 200, 152, 12).x).toBe(3);
	});

	it("sameLayout ignores the order of the list", () => {
		expect(
			sameLayout([t("a", 0, 0), t("b", 1, 0)], [t("b", 1, 0), t("a", 0, 0)]),
		).toBe(true);
		expect(sameLayout([t("a", 0, 0)], [t("a", 1, 0)])).toBe(false);
		expect(sameLayout([t("a", 0, 0)], [t("a", 0, 0, "2x1")])).toBe(false);
		expect(sameLayout([t("a", 0, 0)], [])).toBe(false);
	});
});

/** Whether a tile has another tile under it in its columns (then a move down has somewhere to go). */
const hasTileBelow = (layout: Placement[], cols: number, tile: Placement) => {
	const { w, h } = sizeCells(tile.size, cols);
	return layout.some(
		(o) =>
			o.id !== tile.id &&
			o.y >= tile.y + h &&
			o.x < tile.x + w &&
			tile.x < o.x + sizeCells(o.size, cols).w,
	);
};

/**
 * One row down: the layout stays valid and stable, and the key is never dead. The tile changes its cell; when it cannot (the
 * gaps closing bring it back, because the tile that was under it went up past it) the layout changes and nothing is left under it.
 */
const expectDown = (
	layout: Placement[],
	cols: number,
	tile: Placement,
	label: string,
): Placement[] => {
	const out = move(layout, cols, tile.id, { x: tile.x, y: tile.y + 1 });
	const note = `${label}: ${tile.id} down at ${cols} columns in ${layout
		.map((p) => `${p.id}:${p.x},${p.y},${p.size}`)
		.join(" ")}`;
	expect(overlapping(out, cols), note).toBe(false);
	expect(compact(out, cols), note).toEqual(out);
	expect(out, note).toHaveLength(layout.length);
	if (!hasTileBelow(layout, cols, tile)) return out;
	const now = out.find((p) => p.id === tile.id) as Placement;
	if (now.x !== tile.x || now.y !== tile.y) return out;
	expect(sameLayout(out, layout), `${note} (dead key)`).toBe(false);
	expect(hasTileBelow(out, cols, now), `${note} (not at the bottom)`).toBe(
		false,
	);
	return out;
};

describe("move down over a hole (a wide tile that rests on one column)", () => {
	// What the grid draws on a host without a feature: the default layout minus the gated tiles, made valid by `normalize`.
	const GATED: Record<string, string> = {
		machines: "machines",
		stacks: "docker",
		"recent-events": "activity",
	};
	const withFeatures = (
		widthClass: "desktop" | "medium" | "phone",
		cols: number,
		off: readonly string[],
	): Placement[] => {
		// as `useGridEditor` draws it: normalised in the class's own columns, flowed only when the grid has fewer
		const own = normalize(
			underAttention(widthClass).filter(
				(p) => !off.includes(GATED[p.id] ?? ""),
			),
			columnsOfClass(widthClass),
		);
		return cols === columnsOfClass(widthClass) ? own : toColumns(own, cols);
	};

	it("desktop, Machines off: ArrowDown on CPU puts it below Disks, which rests on Stacks", () => {
		const layout = withFeatures("desktop", 12, ["machines"]);
		// the review's case: Disks (2 tiles wide) is in row 2 and the cell under CPU is free
		expect(at(layout, "disks")).toEqual([0, 2]);
		const out = move(layout, 12, "cpu", { x: 0, y: 1 });
		expect(at(out, "cpu")).not.toEqual([0, 0]);
		expect(at(out, "cpu")[1]).toBeGreaterThan(at(out, "disks")[1] ?? 0);
		expect(overlapping(out, 12)).toBe(false);
		expect(compact(out, 12)).toEqual(out);
	});

	it("desktop, Docker off: ArrowDown on Memory moves it", () => {
		const layout = withFeatures("desktop", 12, ["docker"]);
		const out = move(layout, 12, "memory", { x: 3, y: 1 });
		expect(at(out, "memory")).not.toEqual([3, 0]);
		expect(overlapping(out, 12)).toBe(false);
	});

	it("medium, Machines off: ArrowDown on Reachability moves it", () => {
		const layout = withFeatures("medium", 9, ["machines"]);
		const tile = layout.find((p) => p.id === "reachability");
		const out = move(layout, 9, "reachability", {
			x: tile?.x ?? 0,
			y: (tile?.y ?? 0) + 1,
		});
		expect(at(out, "reachability")).not.toEqual([tile?.x, tile?.y]);
		expect(overlapping(out, 9)).toBe(false);
		expect(compact(out, 9)).toEqual(out);
	});

	it("phone, Machines off and Docker off: ArrowDown on the tile above a hole moves it", () => {
		for (const off of [["machines"], ["docker"], ["machines", "docker"]]) {
			const layout = withFeatures("phone", 2, off);
			for (const tile of layout) {
				const out = expectDown(layout, 2, tile, `off ${off}`);
				// with a tile below, the tile itself moves (here every such tile has somewhere lower to go)
				if (hasTileBelow(layout, 2, tile))
					expect(at(out, tile.id), `${tile.id}, off ${off}`).not.toEqual([
						tile.x,
						tile.y,
					]);
			}
		}
	});

	it("an explicit move down is not undone by the gap closing: a hole then a wide tile on another column", () => {
		// (0,1) is a hole: w (2 wide) rests on c
		const holed = [
			t("a", 0, 0),
			t("b", 1, 0),
			t("c", 1, 1),
			t("w", 0, 2, "2x1"),
		];
		expect(compact(holed, 2)).toEqual(holed);
		const out = move(holed, 2, "a", { x: 0, y: 1 });
		expect(at(out, "a")[1]).toBeGreaterThan(at(out, "w")[1] ?? 0);
		expect(overlapping(out, 2)).toBe(false);
	});

	// Property: in every default layout, with each gated feature on and off, a one-row move down changes the tile's cell, unless the
	// tile is already as low as it can go (nothing under it in its columns).
	for (const [widthClass, cols] of [
		["desktop", 12],
		["medium", 9],
		["phone", 2],
		["phone", 1],
	] as const)
		it(`${cols} columns (${widthClass}): one row down changes every tile that has a tile below it, for every feature set`, () => {
			const sets: string[][] = [];
			const features = ["machines", "docker", "activity"];
			for (let mask = 0; mask < 8; mask += 1)
				sets.push(features.filter((_, i) => (mask >> i) & 1));
			for (const off of sets) {
				const layout = withFeatures(widthClass, cols, off);
				for (const tile of layout) {
					const out = expectDown(
						layout,
						cols,
						tile,
						`off: ${off.join(",") || "none"}`,
					);
					// in the default layouts the tile always moves itself
					if (hasTileBelow(layout, cols, tile))
						expect(
							at(out, tile.id),
							`${tile.id} down at ${cols} columns, off: ${off.join(",") || "none"}`,
						).not.toEqual([tile.x, tile.y]);
				}
			}
		});
});

describe("move down in layouts the owner made", () => {
	// A small seeded generator, so a failure repeats.
	const random = (seed: number) => () => {
		seed = (seed * 1664525 + 1013904223) % 4294967296;
		return seed / 4294967296;
	};

	it("after random moves, resizes and arrows, every tile with a tile below it moves down, and nothing overlaps", () => {
		for (const [widthClass, cols] of [
			["phone", 2],
			["medium", 9],
			["desktop", 12],
		] as const) {
			const next = random(cols * 7919);
			for (let session = 0; session < 60; session += 1) {
				let layout = normalize(defaultLayout(widthClass), cols);
				for (let step = 0; step < 25; step += 1) {
					const tile = layout[Math.floor(next() * layout.length)] as Placement;
					const kind = next();
					if (kind < 0.25) {
						layout = move(layout, cols, tile.id, {
							x: Math.floor(next() * cols),
							y: Math.floor(next() * 6),
						});
					} else if (kind < 0.4) {
						const sizes = (["1x1", "2x1", "1x2", "2x2", "row"] as const).map(
							(shape) => gridSize(shape, cols),
						);
						layout =
							resize(
								layout,
								cols,
								tile.id,
								sizes[Math.floor(next() * sizes.length)] ?? "row",
								sizes,
							) ?? layout;
					} else if (kind < 0.55) {
						layout = nudge(layout, cols, tile.id, next() < 0.5 ? -1 : 1, 0);
					} else {
						layout = expectDown(layout, cols, tile, `session ${session}`);
					}
					expect(overlapping(layout, cols)).toBe(false);
					expect(compact(layout, cols)).toEqual(layout);
				}
			}
		}
	});
});

describe("rows of one line", () => {
	const quiet = (p: Placement) => p.kind === ("attention" as Placement["kind"]);
	const note = { ...t("note", 0, 0, "row"), kind: "attention" } as Placement;

	it("a quiet tile one row high and alone in its row makes that row one line; anything beside it does not", () => {
		expect([...lineRows([note, t("a", 0, 1)], 12, quiet)]).toEqual([0]);
		const half = { ...note, size: "6x1" } as Placement;
		expect([...lineRows([half, t("a", 6, 0)], 12, quiet)]).toEqual([]);
		expect([...lineRows([half, t("a", 0, 1)], 12, quiet)]).toEqual([0]);
		const high = { ...half, size: "6x2" } as Placement;
		expect([...lineRows([high], 12, quiet)]).toEqual([]);
		expect([...lineRows([note], 12, () => false)]).toEqual([]);
	});

	it("for a tile dragged over columns the quiet one does not cover, the row is a whole row: it can stand beside", () => {
		const half = { ...note, size: "6x1" } as Placement;
		expect([...lineRows([half], 12, quiet, { x: 6, w: 3 })]).toEqual([]);
		expect([...lineRows([half], 12, quiet, { x: 5, w: 3 })]).toEqual([0]);
		expect([...lineRows([note], 12, quiet, { x: 9, w: 3 })]).toEqual([0]);
	});

	it("the rows under a line move up with it, and a pointer finds the same rows again", () => {
		const lines = new Set([0, 2]);
		expect([0, 1, 2, 3].map((y) => rowTop(y, lines))).toEqual([
			0, 56, 220, 276,
		]);
		expect(
			[0, 55, 56, 219, 220, 276, 440].map((py) => rowAt(py, lines)),
		).toEqual([0, 0, 1, 1, 2, 3, 4]);
		expect(
			[0, 27, 29, 137, 139, 250].map((py) => nearestRow(py, lines)),
		).toEqual([0, 0, 1, 1, 2, 3]);
		expect(rowTop(2, new Set())).toBe(328);
	});
});
