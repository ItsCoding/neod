import { describe, expect, test } from "vitest";
import {
	MapNode,
	MemoryMap,
	MemoryMapFilter,
	type NewDot,
	type PlacedDot,
	placeNew,
} from "./index.js";

const project = (id: string, size?: number): NewDot => ({
	id,
	kind: "project",
	project: id,
	near: [],
	...(size === undefined ? {} : { size }),
});
const dot = (id: string, of: string | null, near: string[] = []): NewDot => ({
	id,
	kind: "fact",
	project: of,
	near,
});
const facts = (n: number, of: string, from = 0) =>
	Array.from({ length: n }, (_, i) => dot(`${of}-${from + i}`, of));

/** What was placed, as `placeNew` takes it. */
const placedFrom = (added: NewDot[], before = new Map<string, PlacedDot>()) => {
	const found = placeNew(before, added);
	const all = new Map(before);
	for (const { id, project } of added)
		all.set(id, { ...(found.get(id) as { x: number; y: number }), project });
	return all;
};
const far = (a: PlacedDot, b: PlacedDot) => Math.hypot(a.x - b.x, a.y - b.y);
const closest = (places: Map<string, PlacedDot>) => {
	const all = [...places.values()];
	let least = Number.POSITIVE_INFINITY;
	all.forEach((a, i) => {
		for (const b of all.slice(i + 1)) least = Math.min(least, far(a, b));
	});
	return least;
};

const some = [
	project("a"),
	...facts(60, "a"),
	project("b"),
	...facts(20, "b"),
	dot("loose", null),
];

describe("where new dots go", () => {
	test("the same input twice gives the same places", () => {
		expect([...placeNew(new Map(), some)]).toEqual([
			...placeNew(new Map(), some),
		]);
	});

	test("every added dot gets a place, and no two are closer than 24", () => {
		const places = placedFrom(some);
		expect(places.size).toBe(some.length);
		expect(closest(places)).toBeGreaterThanOrEqual(24);
	});

	test("adding 50 moves no old dot, and only the added ones are returned", () => {
		const before = placedFrom(some);
		const more = [...facts(40, "a", 100), project("c"), ...facts(9, "c")];
		const added = placeNew(before, more);
		expect([...added.keys()].sort()).toEqual(more.map((d) => d.id).sort());
		expect(closest(placedFrom(more, before))).toBeGreaterThanOrEqual(24);
	});

	test("members stand around their project, projects apart by their size", () => {
		const places = placedFrom([
			project("a"),
			...facts(200, "a"),
			project("b"),
			...facts(200, "b"),
		]);
		const [a, b] = [places.get("a"), places.get("b")] as PlacedDot[];
		for (const [id, place] of places) {
			if (id === "a" || id === "b") continue;
			const [home, away] = place.project === "a" ? [a, b] : [b, a];
			expect(far(place, home as PlacedDot)).toBeLessThan(
				far(place, away as PlacedDot),
			);
		}
	});

	test("a project given its size keeps that room free", () => {
		const places = placedFrom([project("a", 2000), project("b", 2000)]);
		const [a, b] = [places.get("a"), places.get("b")] as PlacedDot[];
		expect(far(a as PlacedDot, b as PlacedDot)).toBeGreaterThan(1500);
	});

	test("a dot with neighbours stands by them", () => {
		const places = placedFrom([project("a"), ...facts(80, "a")]);
		const near = placedFrom([dot("new", "a", ["a-79", "gone"])], places);
		expect(
			far(near.get("new") as PlacedDot, places.get("a-79") as PlacedDot),
		).toBeLessThan(80);
	});

	test("5,000 dots are placed quickly", () => {
		const started = performance.now();
		const places = placedFrom([project("a"), ...facts(5000, "a")]);
		// wide, for a busy machine: it takes tens of milliseconds, and a search over all pairs takes far longer
		expect(performance.now() - started).toBeLessThan(5000);
		expect(places.size).toBe(5001);
		expect(
			closest(placedFrom([project("x"), ...facts(300, "x")])),
		).toBeGreaterThanOrEqual(24);
	});
});

describe("the months of an opened project", () => {
	const month = (n: number): NewDot => ({
		id: `m_x_2026${String(n).padStart(2, "0")}`,
		kind: "group",
		project: "x",
		near: [],
	});
	const months = Array.from({ length: 12 }, (_, i) => month(i + 1));

	test("stand around its dots, with room for their names", () => {
		// the server places them before the dots of the project
		const places = placeNew(new Map(), [
			project("x", 600),
			...months,
			...facts(600, "x"),
		]);
		const from = places.get("x") as { x: number; y: number };
		const far = (id: string) => {
			const at = places.get(id) as { x: number; y: number };
			return Math.hypot(at.x - from.x, at.y - from.y);
		};
		const dots = Math.max(...facts(600, "x").map((f) => far(f.id)));
		for (const m of months) expect(far(m.id)).toBeGreaterThan(dots * 0.95);
		expect(
			closest(new Map(months.map((m) => [m.id, places.get(m.id) as never]))),
		).toBeGreaterThan(100);
	});
});

describe("what the map is", () => {
	test("a map with lines that are counted", () => {
		const map = {
			nodes: [
				{
					id: "g_a",
					kind: "group",
					label: "garden-planner",
					project: "a",
					x: 0,
					y: -12.5,
					count: 900,
				},
			],
			lines: [["g_a", "g_b", 3]],
			grouped: true,
			total: 901,
		};
		expect(MemoryMap.parse(map)).toEqual(map);
	});

	test("a dot may say its date, its note and that it was marked wrong", () => {
		const dot = {
			id: "p1",
			kind: "page",
			label: "Backups",
			project: "a",
			x: 0,
			y: 0,
			date: 1_790_000_000_000,
			note: "abcdefabcdef",
		};
		expect(MapNode.parse(dot)).toEqual(dot);
		const wrong = {
			...dot,
			kind: "fact",
			note: undefined,
			replaced: true,
			wrong: true,
		};
		expect(MapNode.safeParse(wrong).success).toBe(true);
		expect(MapNode.safeParse({ ...dot, note: "a b" }).success).toBe(false);
		expect(MapNode.safeParse({ ...dot, date: -1 }).success).toBe(false);
	});

	test("a filter has its kinds and whether old ones are shown", () => {
		expect(
			MemoryMapFilter.safeParse({ kinds: ["fact"], old: false }).success,
		).toBe(true);
		expect(
			MemoryMapFilter.safeParse({ kinds: ["x"], old: false }).success,
		).toBe(false);
		expect(MemoryMapFilter.safeParse({ kinds: [] }).success).toBe(false);
	});
});
