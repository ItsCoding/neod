import type { MapNode, MemoryMap } from "@neo/shared";
import { describe, expect, test, vi } from "vitest";
import { drawPlan, fitDots, hitTest, paint, type Scene } from "./canvas";
import { fixtureDots, fixtureServer } from "./fixtures";
import { overlaps } from "./labels";
import { indexMap } from "./model";

const size = { w: 800, h: 560 };
const measure = (text: string) => [...text].length * 6.5;
const ALL = {
	kinds: ["page", "fact", "conversation"] as (
		| "page"
		| "fact"
		| "conversation"
	)[],
	old: true,
};
const scene = (map: MemoryMap, patch: Partial<Scene> = {}): Scene => ({
	index: indexMap(map),
	selected: null,
	hover: null,
	ring: null,
	results: null,
	inside: new Map(),
	...patch,
});
const view = (map: MemoryMap, zoom = 1) => {
	const cam = fitDots(indexMap(map), map.nodes, size) as NonNullable<
		ReturnType<typeof fitDots>
	>;
	return { cam: { ...cam, k: cam.k * zoom }, size, measure, reserved: [] };
};

const small = fixtureServer(
	fixtureDots({ projects: 3, facts: 20, conversations: 8, pages: 3 }),
)(ALL);

describe("what is drawn", () => {
	test("labels do not overlap, at any zoom", () => {
		for (const zoom of [0.5, 1, 2.5, 4]) {
			const plan = drawPlan(scene(small), view(small, zoom));
			for (const [i, a] of plan.labels.entries())
				for (const b of plan.labels.slice(i + 1))
					expect(overlaps(a.box, b.box)).toBe(false);
		}
		// close to a project, every dot has room for its name
		const close = { cam: { x: 0, y: 0, k: 3 }, size, measure, reserved: [] };
		expect(drawPlan(scene(small), close).labels.length).toBeGreaterThan(5);
	});

	test("every project has its name, above or below its dots if need be", () => {
		const plan = drawPlan(scene(small), view(small));
		for (const id of ["p0", "p1", "p2"])
			expect(plan.labels.some((l) => l.id === id)).toBe(true);
		for (const label of plan.labels)
			for (const dot of plan.nodes.filter((n) => n.node.id !== label.id))
				expect(
					overlaps(label.box, [dot.x - 1, dot.y - 1, dot.x + 1, dot.y + 1]),
				).toBe(false);
	});

	test("what is chosen and its neighbours are bright, the rest dim", () => {
		const plan = drawPlan(scene(small, { selected: "f0_0" }), view(small));
		const alpha = (id: string) =>
			plan.nodes.find((n) => n.node.id === id)?.alpha;
		expect(alpha("f0_0")).toBe(1);
		expect(alpha("p0")).toBe(1);
		expect(alpha("c0_0")).toBe(1);
		expect(alpha("f1_3")).toBeLessThan(0.3);
		expect(alpha("p1")).toBeLessThan(0.5);
		expect(plan.edges.some((e) => e.hot)).toBe(true);
		expect(plan.labels.find((l) => l.id === "f0_0")).toBeDefined();
	});

	test("search results are lit", () => {
		const plan = drawPlan(
			scene(small, { results: new Set(["f0_1", "c1_1"]) }),
			view(small),
		);
		const node = (id: string) => plan.nodes.find((n) => n.node.id === id);
		expect(node("f0_1")).toMatchObject({ lit: true, alpha: 1 });
		expect(node("f0_2")).toMatchObject({ lit: false });
		expect(node("f0_2")?.alpha).toBeLessThan(0.3);
	});

	test("a press finds the dot under it", () => {
		const plan = drawPlan(scene(small), view(small));
		const dot = plan.nodes.find(
			(n) => n.node.id === "p1",
		) as (typeof plan.nodes)[0];
		expect(hitTest(plan, dot.x + 2, dot.y - 2, false)?.id).toBe("p1");
		expect(hitTest(plan, -100, -100, false)).toBeNull();
	});

	test("a bubble says how many it holds, or how many were found in it", () => {
		const map = fixtureServer(
			fixtureDots({ projects: 4, facts: 300, conversations: 100 }),
		)(ALL);
		const counted = drawPlan(scene(map), view(map));
		expect(counted.nodes.find((n) => n.node.id === "g_p0")?.text).toBe("402");
		const found = drawPlan(
			scene(map, { results: new Set(), inside: new Map([["g_p0", 3]]) }),
			view(map),
		);
		expect(found.nodes.find((n) => n.node.id === "g_p0")?.text).toBe("3 found");
		expect(found.nodes.find((n) => n.node.id === "g_p1")?.alpha).toBeLessThan(
			0.5,
		);
	});

	test("a frame of 5,000 items measures few names and is planned quickly", () => {
		// no bubbles: more than the server ever sends as dots
		const nodes: MapNode[] = Array.from({ length: 5000 }, (_, i) => ({
			id: `n${i}`,
			kind: i % 500 === 0 ? "project" : i % 3 === 0 ? "conversation" : "fact",
			label: `Note number ${i} about the build`,
			project: `n${i - (i % 500)}`,
			x: (i % 100) * 24,
			y: Math.floor(i / 100) * 24,
		}));
		const map: MemoryMap = {
			nodes,
			lines: nodes
				.filter((n) => n.kind !== "project")
				.map((n) => [n.id, n.project as string, 1]),
			grouped: false,
			total: 5000,
		};
		const still = scene(map);
		const close = {
			cam: { x: 1200, y: 600, k: 2.5 },
			size,
			measure,
			reserved: [],
		};
		for (const at of [view(map), close]) {
			const counted = vi.fn(at.measure);
			drawPlan(still, { ...at, measure: counted });
			// the work, which no busy machine changes
			expect(counted.mock.calls.length).toBeLessThan(500);
			// wide, for a busy machine: it takes a few tens of milliseconds
			const before = performance.now();
			drawPlan(still, at);
			expect(performance.now() - before).toBeLessThan(2000);
		}
	});

	test("names reach the canvas as text", () => {
		const map: MemoryMap = {
			nodes: [
				{
					id: "p",
					kind: "project",
					label: "<img src=x onerror=alert(1)>\u202E",
					project: "p",
					x: 0,
					y: 0,
				},
			],
			lines: [],
			grouped: false,
			total: 1,
		};
		const written: string[] = [];
		const ctx = new Proxy(
			{},
			{
				get: (_, key) =>
					key === "fillText" ? (text: string) => written.push(text) : () => {},
				set: () => true,
			},
		) as unknown as CanvasRenderingContext2D;
		paint(
			ctx,
			drawPlan(scene(map), view(map)),
			{} as never,
			"sans-serif",
			size,
		);
		expect(written).toEqual(["<img src=x onerror=alert(1)…"]);
	});
});
