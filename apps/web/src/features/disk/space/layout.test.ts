import type { DiskNode } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	arcPath,
	breadcrumbs,
	entriesBelow,
	joinPath,
	nestedTreemap,
	type Rect,
	squarify,
	sunburst,
} from "./layout";

const area = (r: Rect) => r.w * r.h;
const overlap = (a: Rect, b: Rect) => {
	const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
	const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
	return w > 1e-6 && h > 1e-6 ? w * h : 0;
};

describe("squarify", () => {
	const items = [
		{ key: "a", value: 600 },
		{ key: "b", value: 300 },
		{ key: "c", value: 200 },
		{ key: "d", value: 100 },
		{ key: "e", value: 50 },
		{ key: "f", value: 50 },
	];
	const bounds: Rect = { x: 0, y: 0, w: 400, h: 250 };

	it("gives each item an area proportional to its value and fills the bounds", () => {
		const cells = squarify(items, bounds);
		const total = items.reduce((s, i) => s + i.value, 0);
		expect(cells).toHaveLength(items.length);
		for (const cell of cells) {
			const value = items.find((i) => i.key === cell.key)?.value ?? 0;
			expect(area(cell.rect)).toBeCloseTo((value / total) * area(bounds), 4);
		}
		expect(cells.reduce((s, c) => s + area(c.rect), 0)).toBeCloseTo(
			area(bounds),
			4,
		);
	});

	it("keeps every cell inside the bounds and no two cells overlap", () => {
		const cells = squarify(items, bounds);
		for (const { rect } of cells) {
			expect(rect.x).toBeGreaterThanOrEqual(-1e-6);
			expect(rect.y).toBeGreaterThanOrEqual(-1e-6);
			expect(rect.x + rect.w).toBeLessThanOrEqual(bounds.w + 1e-6);
			expect(rect.y + rect.h).toBeLessThanOrEqual(bounds.h + 1e-6);
		}
		for (const [i, a] of cells.entries())
			for (const b of cells.slice(i + 1))
				expect(overlap(a.rect, b.rect)).toBe(0);
	});

	it("is stable: largest first, equal values keep their order, and the same input gives the same cells", () => {
		const shuffled = [
			items[3],
			items[0],
			items[5],
			items[1],
			items[4],
			items[2],
		];
		const cells = squarify(shuffled as typeof items, bounds);
		expect(cells.map((c) => c.key)).toEqual(["a", "b", "c", "d", "f", "e"]);
		expect(squarify(items, bounds)).toEqual(squarify(items, bounds));
		const ties = squarify(
			[
				{ key: "x", value: 10 },
				{ key: "y", value: 10 },
				{ key: "z", value: 10 },
			],
			bounds,
		);
		expect(ties.map((c) => c.key)).toEqual(["x", "y", "z"]);
	});

	it("leaves out items with no size and handles one item, no items and empty bounds", () => {
		expect(squarify([], bounds)).toEqual([]);
		expect(squarify([{ key: "z", value: 0 }], bounds)).toEqual([]);
		expect(squarify([{ key: "a", value: 5 }], bounds)).toEqual([
			{ key: "a", rect: bounds },
		]);
		expect(
			squarify([{ key: "a", value: 5 }], { x: 0, y: 0, w: 0, h: 10 }),
		).toEqual([]);
	});

	it("keeps the cells reasonably square for a typical list", () => {
		const cells = squarify(items, bounds);
		for (const { rect } of cells)
			expect(Math.max(rect.w / rect.h, rect.h / rect.w)).toBeLessThan(6);
	});
});

const leaf = (name: string, disk: number): DiskNode => ({
	name,
	disk,
	size: disk,
	dir: false,
});
const dir = (name: string, children: DiskNode[]): DiskNode => ({
	name,
	disk: children.reduce((s, c) => s + c.disk, 0),
	size: children.reduce((s, c) => s + c.size, 0),
	dir: true,
	children,
});

describe("sunburst", () => {
	const tree = dir("/srv", [
		dir("a", [leaf("x", 300), dir("deep", [leaf("y", 100)])]),
		leaf("b", 400),
		{
			name: "2 smaller items",
			disk: 200,
			size: 200,
			dir: false,
			other: { count: 2 },
		},
	]);

	it("puts the children of the root on ring 1, spanning the circle in proportion to their size", () => {
		const arcs = sunburst(tree, "/srv", 4);
		const ring1 = arcs.filter((a) => a.ring === 1);
		expect(ring1.map((a) => a.node.name)).toEqual([
			"a",
			"b",
			"2 smaller items",
		]);
		const full = Math.PI * 2;
		expect(ring1[0]?.a0).toBeCloseTo(0);
		expect(ring1.at(-1)?.a1).toBeCloseTo(full);
		const a = ring1[0];
		expect((a?.a1 ?? 0) - (a?.a0 ?? 0)).toBeCloseTo((400 / 1000) * full);
	});

	it("nests a child inside its parent's angle and gives it a path", () => {
		const arcs = sunburst(tree, "/srv", 4);
		const a = arcs.find((x) => x.path === "/srv/a");
		const x = arcs.find((y) => y.path === "/srv/a/x");
		expect(x?.ring).toBe(2);
		expect(x?.a0).toBeGreaterThanOrEqual(a?.a0 ?? 0);
		expect(x?.a1).toBeLessThanOrEqual((a?.a1 ?? 0) + 1e-9);
		expect(arcs.find((y) => y.path === "/srv/a/deep/y")?.ring).toBe(3);
	});

	it("shows at most the asked rings, and gives an `other` node no path", () => {
		expect(Math.max(...sunburst(tree, "/srv", 2).map((a) => a.ring))).toBe(2);
		const other = sunburst(tree, "/srv", 4).find((a) => a.node.other);
		expect(other?.path).toBeNull();
	});

	it("skips arcs too thin to see and an empty tree", () => {
		const thin = dir("/", [leaf("big", 1_000_000), leaf("tiny", 1)]);
		expect(sunburst(thin, "/", 4).map((a) => a.node.name)).toEqual(["big"]);
		expect(sunburst(dir("/", []), "/", 4)).toEqual([]);
	});

	it("draws a full ring when one child fills the circle", () => {
		const one = dir("/", [leaf("only", 10)]);
		const [arc] = sunburst(one, "/", 4);
		expect((arc?.a1 ?? 0) - (arc?.a0 ?? 0)).toBeCloseTo(Math.PI * 2);
		expect(arcPath(0, 0, 10, 20, arc?.a0 ?? 0, arc?.a1 ?? 0)).toMatch(/Z$/);
	});
});

describe("arcPath", () => {
	it("is an annular sector with a large-arc flag only past half a turn", () => {
		const small = arcPath(0, 0, 10, 20, 0, Math.PI / 2);
		expect(small).toMatch(/^M/);
		expect(small).toContain("A20 20 0 0 1");
		const large = arcPath(0, 0, 10, 20, 0, Math.PI * 1.5);
		expect(large).toContain("A20 20 0 1 1");
	});
});

describe("paths", () => {
	it("joins a folder and a name, also under the root", () => {
		expect(joinPath("/", "var")).toBe("/var");
		expect(joinPath("/var", "lib")).toBe("/var/lib");
	});

	it("makes the breadcrumb from the root to the folder", () => {
		expect(breadcrumbs("/", "/")).toEqual([{ name: "/", path: "/" }]);
		expect(breadcrumbs("/", "/var/lib")).toEqual([
			{ name: "/", path: "/" },
			{ name: "var", path: "/var" },
			{ name: "lib", path: "/var/lib" },
		]);
		expect(breadcrumbs("/mnt/neo/nas", "/mnt/neo/nas/a/b")).toEqual([
			{ name: "/mnt/neo/nas", path: "/mnt/neo/nas" },
			{ name: "a", path: "/mnt/neo/nas/a" },
			{ name: "b", path: "/mnt/neo/nas/a/b" },
		]);
		expect(breadcrumbs("/srv", "/etc")).toEqual([
			{ name: "/srv", path: "/srv" },
		]);
	});
});

describe("nestedTreemap", () => {
	const leaf = (name: string, disk: number): DiskNode => ({
		name,
		disk,
		size: disk,
		dir: false,
	});
	const folder = (name: string, children: DiskNode[]): DiskNode => ({
		name,
		disk: children.reduce((s, c) => s + c.disk, 0),
		size: children.reduce((s, c) => s + c.size, 0),
		dir: true,
		children,
	});
	const tree = folder("/", [
		folder("var", [
			folder("lib", [leaf("a.db", 400), leaf("b.db", 300), leaf("c.db", 100)]),
			leaf("syslog", 200),
		]),
		folder("srv", [leaf("movie.mkv", 500)]),
	]);
	const bounds: Rect = { x: 0, y: 0, w: 1000, h: 600 };

	it("draws the grandchildren inside their parents: a group per folder that has children, a cell per file", () => {
		const cells = nestedTreemap(tree, "/", bounds, { levels: 3 });
		const by = (path: string) => cells.find((c) => c.path === path);
		expect(by("/var")?.group).toBe(true);
		expect(by("/var/lib")?.group).toBe(true);
		expect(by("/var/lib/a.db")?.group).toBe(false);
		expect(by("/var/lib/a.db")?.level).toBe(3);
		const inside = (inner?: Rect, outer?: Rect) =>
			inner !== undefined &&
			outer !== undefined &&
			inner.x >= outer.x - 1e-6 &&
			inner.y >= outer.y - 1e-6 &&
			inner.x + inner.w <= outer.x + outer.w + 1e-6 &&
			inner.y + inner.h <= outer.y + outer.h + 1e-6;
		expect(inside(by("/var/lib/a.db")?.rect, by("/var/lib")?.rect)).toBe(true);
		expect(inside(by("/var/lib")?.rect, by("/var")?.rect)).toBe(true);
		expect(inside(by("/var")?.rect, bounds)).toBe(true);
	});

	it("leaves a header strip on top of a group for its name and size", () => {
		const cells = nestedTreemap(tree, "/", bounds, { levels: 3, header: 18 });
		const group = cells.find((c) => c.path === "/var");
		const child = cells.find((c) => c.path === "/var/lib");
		expect((child?.rect.y ?? 0) - (group?.rect.y ?? 0)).toBeGreaterThanOrEqual(
			18,
		);
	});

	it("stops at the asked number of levels: a folder at the last level is one cell, not a group", () => {
		const cells = nestedTreemap(tree, "/", bounds, { levels: 2 });
		expect(cells.some((c) => c.path === "/var/lib/a.db")).toBe(false);
		expect(cells.find((c) => c.path === "/var/lib")?.group).toBe(false);
		expect(cells.find((c) => c.path === "/var/lib")?.level).toBe(2);
	});

	it("each sibling has an area in proportion to its size inside the same parent", () => {
		const cells = nestedTreemap(tree, "/", bounds, {
			levels: 3,
			header: 0,
			pad: 0,
		});
		const a = cells.find((c) => c.path === "/var/lib/a.db")?.rect;
		const b = cells.find((c) => c.path === "/var/lib/b.db")?.rect;
		expect(
			((a?.w ?? 0) * (a?.h ?? 0)) / ((b?.w ?? 1) * (b?.h ?? 1)),
		).toBeCloseTo(400 / 300);
	});

	it("does not overlap siblings", () => {
		const cells = nestedTreemap(tree, "/", bounds, { levels: 3 });
		const sib = cells.filter((c) => c.parentKey === "/var/lib");
		for (const [i, x] of sib.entries())
			for (const y of sib.slice(i + 1)) expect(overlap(x.rect, y.rect)).toBe(0);
	});

	it("merges the items too small to see into one 'N smaller items' cell that cannot be opened", () => {
		const many = folder("/", [
			leaf("big", 1_000_000),
			...Array.from({ length: 12 }, (_, i) => leaf(`t${i}`, 10)),
		]);
		const cells = nestedTreemap(many, "/", bounds, {
			levels: 1,
			minW: 30,
			minH: 20,
		});
		const merged = cells.find((c) => c.merged !== undefined);
		expect(merged?.merged).toBe(12);
		expect(merged?.node.name).toBe("12 smaller items");
		expect(merged?.path).toBeNull();
		expect(cells.some((c) => c.node.name === "t3")).toBe(false);
		expect(cells.find((c) => c.path === "/big")).toBeDefined();
	});

	it("an existing 'N smaller items' node counts its own number in a merge", () => {
		const t = folder("/", [
			leaf("big", 1_000_000),
			leaf("x", 5),
			{
				name: "40 smaller items",
				disk: 10,
				size: 10,
				dir: false,
				other: { count: 40 },
			},
		]);
		const cells = nestedTreemap(t, "/", bounds, {
			levels: 1,
			minW: 30,
			minH: 20,
		});
		expect(cells.find((c) => c.merged !== undefined)?.merged).toBe(41);
	});

	it("never gives two cells the same key, however many rounds of merging a folder needs (review m-11)", () => {
		let seed = 12345;
		const next = () => {
			seed = (seed * 1103515245 + 12345) % 2 ** 31;
			return seed / 2 ** 31;
		};
		for (let n = 0; n < 400; n++) {
			const count = 3 + Math.floor(next() * 60);
			const kids = Array.from({ length: count }, (_, i) =>
				leaf(`f${i}`, Math.max(1, Math.floor(next() ** 6 * 1_000_000))),
			);
			const cells = nestedTreemap(
				folder("/", kids),
				"/",
				{ x: 0, y: 0, w: 100 + next() * 500, h: 60 + next() * 300 },
				{ levels: 1, minW: 30, minH: 20 },
			);
			const keys = cells.map((c) => c.key);
			expect(new Set(keys).size).toBe(keys.length);
			expect(
				cells.filter((c) => c.merged !== undefined).length,
			).toBeLessThanOrEqual(1);
		}
	});

	it("gives a group's descendants the colour index of its top level item", () => {
		const cells = nestedTreemap(tree, "/", bounds, { levels: 3 });
		const top = cells.find((c) => c.path === "/var");
		expect(cells.find((c) => c.path === "/var/lib/a.db")?.top).toBe(top?.top);
		expect(cells.find((c) => c.path === "/srv")?.top).not.toBe(top?.top);
	});

	it("an empty folder gives no cells", () => {
		expect(nestedTreemap(folder("/", []), "/", bounds, { levels: 3 })).toEqual(
			[],
		);
	});
});

describe("entriesBelow", () => {
	const tree: DiskNode = {
		name: "d",
		disk: 10,
		size: 10,
		dir: true,
		children: [
			{ name: "f", disk: 1, size: 1, dir: false },
			{
				name: "sub",
				disk: 5,
				size: 5,
				dir: true,
				children: [{ name: "g", disk: 5, size: 5, dir: false }],
			},
			{
				name: "9 smaller items",
				disk: 4,
				size: 4,
				dir: false,
				other: { count: 9 },
			},
		],
	};
	it("counts the files and folders in the scan's tree, an `other` node as the entries it stands for", () => {
		expect(entriesBelow(tree)).toBe(1 + 1 + 1 + 9);
	});
	it("is null for a file and for an `other` node", () => {
		expect(
			entriesBelow({ name: "f", disk: 1, size: 1, dir: false }),
		).toBeNull();
		expect(
			entriesBelow({
				name: "x",
				disk: 1,
				size: 1,
				dir: false,
				other: { count: 3 },
			}),
		).toBeNull();
	});
	it("a folder with no children listed has none counted", () => {
		expect(entriesBelow({ name: "e", disk: 1, size: 1, dir: true })).toBe(0);
	});
});
