import { describe, expect, test } from "vitest";
import {
	type HomeLayout,
	HomeLayoutSetInput,
	HomePlacement,
	lenientHomeLayout,
	MAX_PLACEMENTS,
} from "./home-layout.js";

const cpu = { id: "cpu-1", kind: "cpu", x: 0, y: 0, size: "1x1" } as const;

describe("HomePlacement", () => {
	test("takes the ids, cells and sizes of the grid", () => {
		expect(HomePlacement.parse({ ...cpu, size: "row" }).size).toBe("row");
		for (const id of ["", "Cpu", "a_b", "a".repeat(41), "a b"])
			expect(HomePlacement.safeParse({ ...cpu, id }).success).toBe(false);
		for (const size of ["3x1", "1x3", "0x0", "wide"])
			expect(HomePlacement.safeParse({ ...cpu, size }).success).toBe(false);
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

describe("lenientHomeLayout", () => {
	test("a layout survives a round trip", () => {
		const layout: HomeLayout = {
			version: 1,
			classes: {
				desktop: {
					placements: [
						cpu,
						{ id: "disks", kind: "disks", x: 0, y: 1, size: "2x1" },
					],
				},
				phone: { placements: [{ ...cpu, id: "p" }] },
			},
		};
		expect(lenientHomeLayout(JSON.parse(JSON.stringify(layout)))).toEqual(
			layout,
		);
	});

	test("unknown kinds and invalid placements are dropped, the rest is kept, a repeated id keeps its first", () => {
		const read = lenientHomeLayout({
			version: 1,
			classes: {
				desktop: {
					placements: [
						cpu,
						{ id: "x", kind: "from-the-future", x: 0, y: 1, size: "1x1" },
						{ id: "Bad Id", kind: "memory", x: 1, y: 0, size: "1x1" },
						{ id: "m", kind: "memory", x: 1, y: 0, size: "9x9" },
						{ id: "cpu-1", kind: "memory", x: 1, y: 0, size: "1x1" },
						{ id: "ok", kind: "memory", x: 1, y: 0, size: "2x1" },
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

	test("anything that is not a layout reads as empty", () => {
		for (const value of [null, undefined, 3, "x", [], { classes: 5 }])
			expect(lenientHomeLayout(value)).toEqual({ version: 1, classes: {} });
	});

	test("a class that was never stored stays absent (it shows its default)", () => {
		expect(
			lenientHomeLayout({ version: 1, classes: { medium: { placements: [] } } })
				.classes,
		).toEqual({ medium: { placements: [] } });
	});
});
