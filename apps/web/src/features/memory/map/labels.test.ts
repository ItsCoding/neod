import { describe, expect, test } from "vitest";
import {
	type Box,
	directionOf,
	overlaps,
	placeLabels,
	short,
	type WantedLabel,
} from "./labels";

const size = { w: 400, h: 300 };
const measure = (text: string) => [...text].length * 7;
const wanted = (id: string, x: number, y: number, rank = 40): WantedLabel => ({
	id,
	rank,
	text: `name of ${id}`,
	x,
	y,
	r: 6,
});
const dot = (id: string, x: number, y: number) => ({
	id,
	box: [x - 6, y - 6, x + 6, y + 6] as Box,
});

describe("shortening a name", () => {
	test("a long name ends with an ellipsis", () => {
		expect(short("abcdefghij", 5)).toBe("abcd…");
		expect(short("abc", 5)).toBe("abc");
	});

	test("an emoji of many parts is never cut apart", () => {
		const family = "👨‍👩‍👧‍👦";
		expect(short(family.repeat(9), 4)).toBe(`${family.repeat(3)}…`);
		expect(short("🇨🇭🇨🇭🇨🇭", 2)).toBe("🇨🇭…");
	});

	test("a tower of marks on one letter is cut down", () => {
		const tower = `a${"\u0301".repeat(5000)}`;
		expect(short(tower, 20).length).toBeLessThanOrEqual(8);
	});

	test("right-to-left names say their direction", () => {
		expect(directionOf("שלום world")).toBe("rtl");
		expect(directionOf("12: مرحبا")).toBe("rtl");
		expect(directionOf("hello שלום")).toBe("ltr");
		expect(directionOf("…")).toBe("ltr");
	});
});

describe("placing names", () => {
	test("labels do not overlap each other, a dot or what lies on the drawing", () => {
		const dots: ReturnType<typeof dot>[] = [];
		const names: WantedLabel[] = [];
		for (let i = 0; i < 120; i++) {
			const x = 20 + ((i * 53) % 360);
			const y = 20 + ((i * 29) % 260);
			dots.push(dot(`d${i}`, x, y));
			names.push(wanted(`d${i}`, x, y));
		}
		const reserved: Box[] = [[300, 0, 400, 50]];
		const placed = placeLabels(names, dots, reserved, size, measure, 44);
		expect(placed.length).toBeGreaterThan(3);
		for (const [i, a] of placed.entries()) {
			expect(a.box[0]).toBeGreaterThanOrEqual(0);
			expect(a.box[2]).toBeLessThanOrEqual(size.w);
			for (const b of placed.slice(i + 1))
				expect(overlaps(a.box, b.box)).toBe(false);
			for (const d of dots)
				if (d.id !== a.id) expect(overlaps(a.box, d.box)).toBe(false);
			for (const r of reserved) expect(overlaps(a.box, r)).toBe(false);
		}
	});

	test("the higher rank gets the place", () => {
		const placed = placeLabels(
			[wanted("low", 200, 150, 20), wanted("high", 200, 152, 80)],
			[],
			[],
			size,
			measure,
			44,
		);
		expect(placed[0]?.id).toBe("high");
		expect(placed[0]?.strong).toBe(true);
	});

	test("the chosen dot always says its name, on a plate if it must", () => {
		// boxed in on all four sides
		const dots = [
			dot("me", 200, 150),
			dot("a", 200, 165),
			dot("b", 200, 135),
			dot("c", 215, 150),
			dot("d", 185, 150),
		];
		const [placed] = placeLabels(
			[wanted("me", 200, 150, 100)],
			dots,
			[],
			size,
			measure,
			44,
		);
		expect(placed).toMatchObject({ id: "me", plate: true });
		expect(
			placeLabels([wanted("me", 200, 150, 40)], dots, [], size, measure, 44),
		).toEqual([]);
	});

	test("a name with no room at its dot takes one of its other places", () => {
		const dots = [
			dot("me", 200, 150),
			dot("a", 200, 165),
			dot("b", 200, 135),
			dot("c", 215, 150),
			dot("d", 185, 150),
		];
		const [placed] = placeLabels(
			[{ ...wanted("me", 200, 150, 80), also: [[200, 90]] }],
			dots,
			[],
			size,
			measure,
			44,
		);
		expect(placed).toMatchObject({ id: "me", x: 200, y: 90, plate: false });
	});

	test("a name of wide characters is cut by its width too", () => {
		const wide = (text: string) => [...text].length * 30;
		const [placed] = placeLabels(
			[{ ...wanted("w", 200, 150), text: "🇨🇭".repeat(28) }],
			[],
			[],
			size,
			wide,
			44,
		);
		expect(wide(placed?.text ?? "")).toBeLessThanOrEqual(240);
		expect(placed?.text.endsWith("…")).toBe(true);
	});

	test("a project name that finds no room is tried shorter", () => {
		const [placed] = placeLabels(
			[{ ...wanted("p", 100, 150, 80), text: "a-rather-long-project-name" }],
			// something on both sides, closer than the long name is wide
			[
				dot("l", 30, 165),
				dot("m", 170, 165),
				dot("n", 30, 135),
				dot("o", 170, 135),
				dot("r", 114, 150),
				dot("s", 86, 150),
			],
			[],
			size,
			measure,
			44,
		);
		expect(placed?.text).toBe("a-rather-lo…");
		expect(placed?.plate).toBe(false);
	});

	test("a name too wide even then is cut to a few characters", () => {
		const [placed] = placeLabels(
			[{ ...wanted("p", 100, 150, 80), text: "a-rather-long-project-name" }],
			[
				dot("l", 62, 165),
				dot("m", 138, 165),
				dot("n", 62, 135),
				dot("o", 138, 135),
				dot("r", 114, 150),
				dot("s", 86, 150),
			],
			[],
			size,
			measure,
			44,
		);
		expect(placed?.text).toBe("a-rat…");
		expect(placed?.plate).toBe(false);
	});

	test("no more names than asked for", () => {
		const names = Array.from({ length: 10 }, (_, i) =>
			wanted(`n${i}`, 100, 20 + i * 27),
		);
		expect(placeLabels(names, [], [], size, measure, 3)).toHaveLength(3);
	});
});
