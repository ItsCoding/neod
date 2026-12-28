import { TileKind } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { MIN_COLUMNS, tileLimits } from "../tiles/limits";
import { type TileDef, tileDef } from "../tiles/registry";
import {
	fitSize,
	type Placement,
	resizeTo,
	shapeOf,
	sizeCells,
	sizeWords,
	supported,
} from "./engine";

/** The sizes of a tile on the 12 and 9 column grids: any width from its smallest, one or two rows. */

const def = (kind: TileKind): TileDef => {
	const found = tileDef(kind);
	if (!found) throw new Error(`no tile ${kind}`);
	return found;
};

const at = (
	id: string,
	kind: TileKind,
	x: number,
	y: number,
	size: Placement["size"],
): Placement => ({ id, kind, x, y, size });

describe("smallest widths", () => {
	const limits = (kind: TileKind) => tileLimits(def(kind));

	it("every tile kind has one, from a sixth to half of the row", () => {
		for (const kind of TileKind.options) {
			expect(MIN_COLUMNS[kind], kind).toBeGreaterThanOrEqual(2);
			expect(MIN_COLUMNS[kind], kind).toBeLessThanOrEqual(6);
		}
	});

	it("is the card's number where a tile has a narrow drawing", () => {
		expect(limits("cpu")).toEqual({ short: 2, tall: 4, row: false });
		expect(limits("machines")).toEqual({ short: 3, tall: 3, row: false });
		expect(limits("system-info")).toEqual({ short: 3, tall: null, row: false });
	});

	it("a tile with no drawing of one row needs two rows when it is narrower than the row", () => {
		expect(limits("today")).toEqual({ short: null, tall: 3, row: false });
		expect(limits("network-globe")).toEqual({
			short: null,
			tall: 6,
			row: true,
		});
		expect(limits("top-talkers")).toEqual({ short: null, tall: 3, row: true });
	});

	it("a tile that already has a narrow drawing of two rows keeps that width", () => {
		expect(limits("connections")).toEqual({ short: 4, tall: 3, row: false });
		expect(limits("clock")).toEqual({ short: 2, tall: null, row: false });
	});
});

describe("fitSize", () => {
	const sized = (kind: TileKind, x: number, w: number, h: number) =>
		fitSize(def(kind), 12, x, w, h);

	it("takes any width from the smallest to the right edge", () => {
		expect(sized("cpu", 0, 5, 1)).toEqual({ x: 0, size: "5x1" });
		expect(sized("cpu", 0, 1, 1)).toEqual({ x: 0, size: "2x1" });
		expect(sized("cpu", 0, 20, 1)).toEqual({ x: 0, size: "12x1" });
		expect(sized("cpu", 9, 6, 1)).toEqual({ x: 9, size: "3x1" });
	});

	it("takes one or two rows, and moves the tile left when two rows need more width than is left", () => {
		expect(sized("cpu", 0, 3, 5)).toEqual({ x: 0, size: "4x2" });
		expect(sized("cpu", 10, 2, 2)).toEqual({ x: 8, size: "4x2" });
		expect(sized("cpu", 0, 3, 0)).toEqual({ x: 0, size: "3x1" });
		expect(sized("clock", 0, 3, 2)).toEqual({ x: 0, size: "3x1" });
	});

	it("stores the whole row of a tile that draws it as the whole row", () => {
		expect(sized("disks", 0, 12, 1)).toEqual({ x: 0, size: "row" });
		expect(sized("disks", 0, 12, 2)).toEqual({ x: 0, size: "12x2" });
		expect(fitSize(def("disks"), 9, 0, 9, 1)).toEqual({ x: 0, size: "row" });
	});

	it("keeps two rows for a narrow tile without a drawing of one", () => {
		expect(sized("today", 0, 3, 1)).toEqual({ x: 0, size: "3x2" });
		expect(sized("network-globe", 0, 6, 1)).toEqual({ x: 0, size: "6x2" });
		expect(sized("network-globe", 0, 12, 1)).toEqual({ x: 0, size: "row" });
		// the whole row only from the left edge
		expect(sized("network-globe", 3, 9, 1)).toEqual({ x: 3, size: "9x2" });
	});
});

describe("the drawing at a size", () => {
	const shape = (kind: TileKind, size: Placement["size"], cols = 12) =>
		shapeOf(def(kind), size, cols);

	it("is the narrow one up to four columns and the wide one from five", () => {
		expect(
			(["2x1", "3x1", "4x1", "5x1", "12x1"] as const).map((s) =>
				shape("cpu", s),
			),
		).toEqual(["1x1", "1x1", "1x1", "2x1", "2x1"]);
		expect(shape("machines", "6x1")).toBe("1x1");
		expect(shape("machines", "3x2")).toBe("1x2");
		expect(shape("machines", "5x2")).toBe("2x2");
		expect(shape("cpu", "4x2")).toBe("2x2");
	});

	it("is the whole row's own drawing across every column", () => {
		expect(shape("disks", "row")).toBe("row");
		expect(shape("disks", "12x1")).toBe("row");
		expect(shape("disks", "9x1", 9)).toBe("row");
		expect(shape("disks", "8x1", 9)).toBe("2x1");
	});

	it("is none below the smallest width, or for a size that is not of this grid", () => {
		expect(shape("cpu", "3x2")).toBeUndefined();
		expect(shape("cpu", "1x1")).toBeUndefined();
		expect(shape("disks", "3x1")).toBeUndefined();
		expect(shape("cpu", "row")).toBeUndefined();
		expect(supported(at("a", "cpu", 0, 0, "3x2"), def("cpu"), 12).size).toBe(
			"3x1",
		);
	});

	it("on a phone only the sizes of the menu count", () => {
		expect(shape("cpu", "2x1", 2)).toBe("2x1");
		expect(shape("disks", "2x1", 2)).toBe("2x1");
		expect(shape("cpu", "1x2", 2)).toBeUndefined();
	});

	it("every width a tile can be given has a drawing", () => {
		for (const kind of TileKind.options)
			for (const cols of [9, 12])
				for (let w = 1; w <= cols; w += 1)
					for (const h of [1, 2]) {
						const { size } = fitSize(def(kind), cols, 0, w, h);
						expect(
							shape(kind, size, cols),
							`${kind} ${size} of ${cols}`,
						).toBeDefined();
					}
	});
});

describe("resizeTo", () => {
	it("gives the tile the size and the others make room", () => {
		const layout = [
			at("a", "cpu", 0, 0, "3x1"),
			at("b", "memory", 3, 0, "3x1"),
		];
		const out = resizeTo(layout, 12, "a", def("cpu"), 4, 1);
		expect(out.map((p) => [p.id, p.x, p.y, p.size])).toEqual([
			["a", 0, 0, "4x1"],
			["b", 3, 1, "3x1"],
		]);
		expect(resizeTo(layout, 12, "nobody", def("cpu"), 4, 1)).toBe(layout);
	});
});

describe("sizeWords", () => {
	const words = (kind: TileKind, size: Placement["size"], cols = 12) =>
		sizeWords(def(kind), cols, size);

	it("says the width in columns and the rows, and when this is the smallest width", () => {
		expect(words("cpu", "4x1")).toEqual({
			text: "CPU: 4 of 12 columns wide, 1 row high.",
			smallest: false,
		});
		expect(words("cpu", "2x1")).toEqual({
			text: "CPU: 2 of 12 columns wide, 1 row high. This is its smallest width.",
			smallest: true,
		});
		expect(words("machines", "3x2", 9).text).toBe(
			"Machines: 3 of 9 columns wide, 2 rows high. This is its smallest width.",
		);
		expect(words("disks", "row").text).toBe(
			"Disks: 12 of 12 columns wide, 1 row high.",
		);
		expect(sizeCells("row", 12).w).toBe(12);
	});
});
