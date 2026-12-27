import { describe, expect, test } from "vitest";
import {
	fitsGrid,
	type HomeLayout,
	HomeLayoutSetInput,
	HomePlacement,
	lenientHomeLayout,
	MAX_PLACEMENTS,
	placementSize,
	TileSize,
	WIDTH_CLASS_COLUMNS,
	withAttention,
} from "./home-layout.js";

const cpu = { id: "cpu-1", kind: "cpu", x: 0, y: 0, size: "3x1" } as const;

describe("HomePlacement", () => {
	test("takes the ids, cells and sizes of the grid", () => {
		for (const size of ["row", "1x1", "5x1", "7x2", "12x2"])
			expect(HomePlacement.parse({ ...cpu, size }).size).toBe(size);
		for (const id of ["", "Cpu", "a_b", "a".repeat(41), "a b"])
			expect(HomePlacement.safeParse({ ...cpu, id }).success).toBe(false);
		for (const size of [
			"13x1",
			"0x1",
			"1x3",
			"3x0",
			"03x1",
			"wide",
			"row ",
			"3x1\n",
			3,
			null,
		])
			expect(HomePlacement.safeParse({ ...cpu, size }).success).toBe(false);
		expect(HomePlacement.safeParse({ ...cpu, x: 11 }).success).toBe(true);
		expect(HomePlacement.safeParse({ ...cpu, x: 12 }).success).toBe(false);
		expect(HomePlacement.safeParse({ ...cpu, x: 1.5 }).success).toBe(false);
		expect(HomePlacement.safeParse({ ...cpu, y: -1 }).success).toBe(false);
	});

	test("a tile's settings may take 2 KB of JSON, not more", () => {
		expect(
			HomePlacement.safeParse({ ...cpu, config: { note: "x".repeat(1900) } })
				.success,
		).toBe(true);
		expect(
			HomePlacement.safeParse({ ...cpu, config: { note: "x".repeat(2100) } })
				.success,
		).toBe(false);
		// the limit is bytes, not characters: 600 emoji are 2400 UTF-8 bytes
		expect(
			HomePlacement.safeParse({ ...cpu, config: { note: "😀".repeat(600) } })
				.success,
		).toBe(false);
	});
});

describe("HomeLayoutSetInput", () => {
	test("at most 60 placements, and an unknown kind is refused when the client sends it", () => {
		const many = Array.from({ length: MAX_PLACEMENTS + 1 }, (_, i) => ({
			...cpu,
			id: `t-${i}`,
		}));
		expect(
			HomeLayoutSetInput.safeParse({ widthClass: "desktop", placements: many })
				.success,
		).toBe(false);
		expect(
			HomeLayoutSetInput.safeParse({
				widthClass: "desktop",
				placements: many.slice(0, MAX_PLACEMENTS),
			}).success,
		).toBe(true);
		expect(
			HomeLayoutSetInput.safeParse({
				widthClass: "desktop",
				placements: [{ ...cpu, kind: "from-the-future" }],
			}).success,
		).toBe(false);
		expect(
			HomeLayoutSetInput.safeParse({ widthClass: "tablet", placements: [] })
				.success,
		).toBe(false);
	});
});

describe("the columns", () => {
	test("12 on a wide window, 9 on a middle one, 2 on a phone", () => {
		expect(WIDTH_CLASS_COLUMNS).toEqual({ desktop: 12, medium: 9, phone: 2 });
	});

	test("a shape a tile draws takes three columns per tile width, one on the phone", () => {
		const of = (widthClass: "desktop" | "medium" | "phone") =>
			TileSize.options.map((size) => placementSize(size, widthClass));
		expect(TileSize.options).toEqual(["1x1", "2x1", "1x2", "2x2", "row"]);
		expect(of("desktop")).toEqual(["3x1", "6x1", "3x2", "6x2", "row"]);
		expect(of("medium")).toEqual(["3x1", "6x1", "3x2", "6x2", "row"]);
		expect(of("phone")).toEqual(["1x1", "2x1", "1x2", "2x2", "row"]);
	});

	test("a tile fits when it ends inside the columns of its class", () => {
		expect(fitsGrid("desktop", { x: 9, size: "3x1" })).toBe(true);
		expect(fitsGrid("desktop", { x: 10, size: "3x1" })).toBe(false);
		expect(fitsGrid("medium", { x: 6, size: "3x2" })).toBe(true);
		expect(fitsGrid("medium", { x: 7, size: "3x1" })).toBe(false);
		expect(fitsGrid("medium", { x: 0, size: "12x1" })).toBe(false);
		expect(fitsGrid("phone", { x: 0, size: "row" })).toBe(true);
		expect(fitsGrid("phone", { x: 1, size: "row" })).toBe(false);
	});
});

describe("a layout stored before the columns changed", () => {
	const old = {
		version: 1,
		classes: {
			desktop: {
				placements: [
					{ id: "a", kind: "cpu", x: 0, y: 0, size: "1x1" },
					{ id: "b", kind: "disks", x: 1, y: 0, size: "2x1" },
					{ id: "c", kind: "notes", x: 3, y: 0, size: "1x2" },
					{
						id: "d",
						kind: "today",
						x: 0,
						y: 1,
						size: "2x2",
						config: { keep: "me" },
					},
					{ id: "e", kind: "traffic", x: 0, y: 3, size: "row" },
				],
			},
			medium: {
				placements: [{ id: "a", kind: "cpu", x: 2, y: 4, size: "1x1" }],
			},
			phone: {
				placements: [
					{ id: "a", kind: "cpu", x: 1, y: 7, size: "1x2" },
					{ id: "b", kind: "disks", x: 0, y: 9, size: "2x2" },
				],
			},
		},
	};

	/** "Needs attention" as the conversion puts it: the whole first row. */
	const attention = {
		id: "attention",
		kind: "attention",
		x: 0,
		y: 0,
		size: "row",
	};

	test("is read with three columns for each old one; the phone keeps its columns", () => {
		const read = lenientHomeLayout(old);
		expect(read.version).toBe(2);
		expect(read.classes.desktop?.placements).toEqual([
			attention,
			{ id: "a", kind: "cpu", x: 0, y: 1, size: "3x1" },
			{ id: "b", kind: "disks", x: 3, y: 1, size: "6x1" },
			{ id: "c", kind: "notes", x: 9, y: 1, size: "3x2" },
			{
				id: "d",
				kind: "today",
				x: 0,
				y: 2,
				size: "6x2",
				config: { keep: "me" },
			},
			{ id: "e", kind: "traffic", x: 0, y: 4, size: "row" },
		]);
		expect(read.classes.medium?.placements).toEqual([
			attention,
			{ id: "a", kind: "cpu", x: 6, y: 5, size: "3x1" },
		]);
		expect(read.classes.phone?.placements).toEqual([
			attention,
			{ id: "a", kind: "cpu", x: 1, y: 8, size: "1x2" },
			{ id: "b", kind: "disks", x: 0, y: 10, size: "2x2" },
		]);
	});

	test("an emptied class gets it too: the older page showed it in its banner", () => {
		const read = lenientHomeLayout({
			version: 1,
			classes: { phone: { placements: [] } },
		});
		expect(read.classes.phone?.placements).toEqual([attention]);
	});

	test("it is not put in twice, nor past the most tiles a class holds", () => {
		const own = withAttention([
			{ id: "attention", kind: "attention", x: 0, y: 5, size: "4x1" },
		]);
		expect(own).toEqual([
			{ id: "attention", kind: "attention", x: 0, y: 5, size: "4x1" },
		]);
		const full = Array.from({ length: MAX_PLACEMENTS }, (_, at) => ({
			id: `cpu-${at}`,
			kind: "cpu" as const,
			x: 0,
			y: at,
			size: "3x1" as const,
		}));
		expect(withAttention(full)).toEqual(full);
	});

	test("in a layout of today a class without it was hidden by the owner, and stays so", () => {
		const read = lenientHomeLayout({
			version: 2,
			classes: { desktop: { placements: [cpu] } },
		});
		expect(read.classes.desktop?.placements).toEqual([cpu]);
	});

	test("reading what was read changes nothing", () => {
		const once = lenientHomeLayout(old);
		expect(lenientHomeLayout(JSON.parse(JSON.stringify(once)))).toEqual(once);
	});

	test("a value without a version is an old one", () => {
		const { version: _, ...unversioned } = old;
		expect(lenientHomeLayout(unversioned)).toEqual(lenientHomeLayout(old));
	});

	test("a tile the old grid let hang over its right edge is pulled inside, as it was drawn", () => {
		const read = lenientHomeLayout({
			version: 1,
			classes: {
				desktop: {
					placements: [{ id: "a", kind: "cpu", x: 7, y: 0, size: "2x1" }],
				},
				medium: {
					placements: [{ id: "a", kind: "cpu", x: 3, y: 0, size: "row" }],
				},
			},
		});
		expect(read.classes.desktop?.placements[1]).toMatchObject({
			x: 6,
			size: "6x1",
		});
		expect(read.classes.medium?.placements[1]).toMatchObject({
			x: 0,
			size: "row",
		});
	});

	test("sizes the old grid did not have are not invented", () => {
		const read = lenientHomeLayout({
			version: 1,
			classes: {
				desktop: {
					placements: [{ id: "a", kind: "cpu", x: 0, y: 0, size: "3x1" }],
				},
			},
		});
		expect(read.classes.desktop?.placements).toEqual([attention]);
	});
});

describe("lenientHomeLayout", () => {
	test("a layout survives a round trip", () => {
		const layout: HomeLayout = {
			version: 2,
			classes: {
				desktop: {
					placements: [
						cpu,
						{ id: "disks", kind: "disks", x: 0, y: 1, size: "5x2" },
					],
				},
				phone: { placements: [{ ...cpu, id: "p", size: "1x1" }] },
			},
		};
		expect(lenientHomeLayout(JSON.parse(JSON.stringify(layout)))).toEqual(
			layout,
		);
	});

	test("unknown kinds and invalid placements are dropped, the rest is kept, a repeated id keeps its first", () => {
		const read = lenientHomeLayout({
			version: 2,
			classes: {
				desktop: {
					placements: [
						cpu,
						{ id: "x", kind: "from-the-future", x: 0, y: 1, size: "3x1" },
						{ id: "Bad Id", kind: "memory", x: 3, y: 0, size: "3x1" },
						{ id: "m", kind: "memory", x: 3, y: 0, size: "99x9" },
						{ id: "cpu-1", kind: "memory", x: 3, y: 0, size: "3x1" },
						{ id: "ok", kind: "memory", x: 3, y: 0, size: "6x1" },
						"junk",
					],
				},
				tablet: { placements: [cpu] },
			},
		});
		expect(read.classes.desktop?.placements.map((p) => p.id)).toEqual([
			"cpu-1",
			"ok",
		]);
		expect(Object.keys(read.classes)).toEqual(["desktop"]);
	});

	test("what is read always fits the grid, so it can be saved again", () => {
		const read = lenientHomeLayout({
			version: 2,
			classes: {
				medium: {
					placements: [{ id: "a", kind: "cpu", x: 8, y: 0, size: "12x2" }],
				},
				phone: {
					placements: [{ id: "a", kind: "cpu", x: 11, y: 0, size: "1x1" }],
				},
			},
		});
		expect(read.classes.medium?.placements[0]).toMatchObject({
			x: 0,
			size: "9x2",
		});
		expect(read.classes.phone?.placements[0]).toMatchObject({
			x: 1,
			size: "1x1",
		});
	});

	test("anything that is not a layout, or a layout of a version this build does not know, reads as empty", () => {
		const classes = { desktop: { placements: [cpu] } };
		for (const value of [
			null,
			undefined,
			3,
			"x",
			[],
			{ classes: 5 },
			{ version: 3, classes },
			{ version: "2", classes },
		])
			expect(lenientHomeLayout(value)).toEqual({ version: 2, classes: {} });
	});

	test("a class that was never stored stays absent (it shows its default)", () => {
		expect(
			lenientHomeLayout({ version: 2, classes: { medium: { placements: [] } } })
				.classes,
		).toEqual({ medium: { placements: [] } });
	});
});
