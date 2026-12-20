import { describe, expect, it } from "vitest";
import { DEFAULT_FILTERS } from "./filters";
import { DIAGRAM_LINKS, DIAGRAM_NODES, result } from "./fixtures";
import {
	filterFor,
	groupLabel,
	layoutSankey,
	ownerBars,
	pathOf,
} from "./sankey";

const diagram = result().diagram;
const node = (id: string) => DIAGRAM_NODES.find((n) => n.id === id)!;

describe("traffic map layout", () => {
	const layout = layoutSankey(diagram, 1000, false);

	it("puts sources, owners and groups in three columns, left to right, inside the width", () => {
		const x = (c: string) =>
			layout.nodes.filter((n) => n.column === c).map((n) => n.x);
		const sx = x("source")[0] as number;
		const ox = x("owner")[0] as number;
		const gx = x("group")[0] as number;
		expect(sx).toBeLessThan(ox);
		expect(ox + layout.ownerW).toBeLessThan(gx);
		expect(gx + layout.barW).toBeLessThanOrEqual(1000);
		for (const c of ["source", "owner", "group"])
			expect(new Set(x(c)).size).toBe(1);
	});

	it("no two nodes of a column overlap, and every node has a height", () => {
		for (const c of ["source", "owner", "group"] as const) {
			const col = layout.nodes
				.filter((n) => n.column === c)
				.sort((a, b) => a.y - b.y);
			for (const n of col) expect(n.h).toBeGreaterThan(0);
			for (let i = 1; i < col.length; i++) {
				const prev = col[i - 1]!;
				expect(col[i]!.y).toBeGreaterThanOrEqual(prev.y + prev.h);
			}
		}
		const last = Math.max(...layout.nodes.map((n) => n.y + n.h));
		expect(layout.height).toBeGreaterThanOrEqual(last);
	});

	it("a link is wider for more bytes, never below 1.2 px, and runs from its source to its target", () => {
		const bySize = [...layout.links].sort((a, b) => a.bytes - b.bytes);
		for (let i = 1; i < bySize.length; i++)
			expect(bySize[i]!.lw).toBeGreaterThanOrEqual(bySize[i - 1]!.lw);
		for (const l of layout.links) {
			expect(l.lw).toBeGreaterThanOrEqual(1.2);
			expect(l.x1).toBeGreaterThan(l.x0);
			expect(l.d.startsWith(`M${l.x0},${l.y0}`)).toBe(true);
		}
		// square-root widths: a link with four times the bytes is twice as wide (before the minimum)
		const a = layoutSankey(
			{
				nodes: [
					{
						id: "source:lan",
						label: "LAN",
						column: "source",
						kind: "lan",
						bytes: 500,
					},
					{
						id: "owner:x",
						label: "x",
						column: "owner",
						kind: "owner",
						owner: "stack:x",
						bytes: 500,
					},
					{
						id: "group:lan:LAN",
						label: "LAN",
						column: "group",
						kind: "lan",
						bytes: 400,
					},
				],
				links: [
					{ source: "source:lan", target: "owner:x", bytes: 100_000_000 },
					{ source: "owner:x", target: "group:lan:LAN", bytes: 25_000_000 },
				],
			},
			1000,
			false,
		);
		const [big, small] = a.links as [(typeof a.links)[0], (typeof a.links)[0]];
		expect(big.lw / small.lw).toBeCloseTo(2, 5);
	});

	it("gigabytes of traffic do not make the map taller than a screen", () => {
		const big = layoutSankey(
			{
				nodes: diagram.nodes.map((n) => ({ ...n, bytes: n.bytes * 5_000 })),
				links: diagram.links.map((l) => ({ ...l, bytes: l.bytes * 5_000 })),
			},
			1000,
			false,
		);
		expect(big.height).toBeLessThan(700);
		for (const l of big.links) expect(l.lw).toBeGreaterThanOrEqual(1.2);
	});

	it("the links of a node stay inside the node's height", () => {
		for (const l of layout.links) {
			const a = layout.nodes.find((n) => n.id === l.source)!;
			const b = layout.nodes.find((n) => n.id === l.target)!;
			expect(l.y0).toBeGreaterThanOrEqual(a.y - 0.01);
			expect(l.y0).toBeLessThanOrEqual(a.y + a.h + 0.01);
			expect(l.y1).toBeGreaterThanOrEqual(b.y - 0.01);
			expect(l.y1).toBeLessThanOrEqual(b.y + b.h + 0.01);
		}
	});

	it("ignores a link to a node that is not there and an empty diagram", () => {
		const l = layoutSankey(
			{
				nodes: DIAGRAM_NODES,
				links: [
					...DIAGRAM_LINKS,
					{ source: "nope", target: "owner:stack:immich", bytes: 5 },
				],
			},
			1000,
			false,
		);
		expect(l.links).toHaveLength(DIAGRAM_LINKS.length);
		const empty = layoutSankey({ nodes: [], links: [] }, 1000, false);
		expect(empty.nodes).toEqual([]);
		expect(Number.isFinite(empty.height)).toBe(true);
	});

	it("marks a link as inbound when it leaves a source", () => {
		expect(
			layout.links
				.filter((l) => l.dir === "in")
				.map((l) => l.source)
				.sort(),
		).toEqual(["source:lan", "source:tunnel"]);
	});
});

describe("what a click filters", () => {
	it("an owner: only that owner; the same owner again clears it", () => {
		const immich = node("owner:stack:immich");
		expect(filterFor(immich, DEFAULT_FILTERS)).toEqual({
			owners: ["stack:immich"],
		});
		expect(
			filterFor(immich, { ...DEFAULT_FILTERS, owners: ["stack:immich"] }),
		).toEqual({
			owners: [],
		});
		expect(
			filterFor(immich, {
				...DEFAULT_FILTERS,
				owners: ["stack:immich", "unit:caddy"],
			}),
		).toEqual({ owners: ["stack:immich"] });
	});

	it("a source: the inbound flows of its scope; again undoes it", () => {
		const lan = node("source:lan");
		expect(filterFor(lan, DEFAULT_FILTERS)).toEqual({
			dir: "in",
			scopes: ["lan"],
		});
		expect(
			filterFor(lan, { ...DEFAULT_FILTERS, dir: "in", scopes: ["lan"] }),
		).toEqual({
			dir: "both",
			scopes: ["internet", "lan", "tailscale", "tunnel"],
		});
	});

	it("a group on the right: an internet organisation or country is a filter of its own, not a search (N2); a network group is its scope; Other does nothing", () => {
		const github = node("group:internet:GitHub, Inc.");
		expect(groupLabel(github.id)).toBe("GitHub, Inc.");
		expect(filterFor(github, DEFAULT_FILTERS)).toEqual({
			org: "GitHub, Inc.",
			country: "",
			dir: "out",
		});
		expect(
			filterFor(github, {
				...DEFAULT_FILTERS,
				org: "GitHub, Inc.",
				dir: "out",
			}),
		).toEqual({
			org: "",
			country: "",
			dir: "both",
		});
		// a group named by its country (the address has no organisation)
		const de = {
			...github,
			id: "group:internet:DE",
			label: "DE",
			by: "country" as const,
		};
		expect(filterFor(de, DEFAULT_FILTERS)).toEqual({
			org: "",
			country: "DE",
			dir: "out",
		});
		// "Other internet" has neither: nothing to filter by
		const unnamed = {
			...github,
			id: "group:internet:Other internet",
			label: "Other internet",
			by: undefined,
		};
		expect(filterFor(unnamed, DEFAULT_FILTERS)).toEqual({});
		const lanGroup = {
			...github,
			id: "group:lan:LAN",
			label: "LAN",
			kind: "lan" as const,
		};
		expect(filterFor(lanGroup, DEFAULT_FILTERS)).toEqual({
			dir: "out",
			scopes: ["lan"],
		});
		expect(
			filterFor({ ...github, id: "group:other" }, DEFAULT_FILTERS),
		).toEqual({});
	});
});

describe("hover paths", () => {
	const layout = layoutSankey(diagram, 1000, false);

	it("a node lights itself and everything it touches; a link lights its two ends", () => {
		const p = pathOf(layout, { node: "owner:stack:immich" });
		expect([...p.nodes].sort()).toEqual(
			[
				"group:internet:Cloudflare, Inc.",
				"group:internet:GitHub, Inc.",
				"owner:stack:immich",
				"source:tunnel",
			].sort(),
		);
		expect(p.links.size).toBe(3);
		const i = layout.links.findIndex((l) => l.source === "source:lan");
		const q = pathOf(layout, { link: i });
		expect([...q.nodes].sort()).toEqual(["owner:unit:caddy", "source:lan"]);
	});
});

describe("phone bars", () => {
	it("one bar per owner, in and out on one square-root scale, with the top destinations", () => {
		const bars = ownerBars(diagram);
		expect(bars.map((b) => b.node.owner)).toEqual([
			"stack:immich",
			"unit:caddy",
			"stack:jellyfin",
		]);
		const immich = bars[0]!;
		expect(immich.inPct).toBe(100);
		expect(immich.outPct).toBeGreaterThan(0);
		expect(immich.outPct).toBeLessThan(100);
		expect(immich.tops).toEqual(["Cloudflare, Inc.", "GitHub, Inc."]);
		expect(immich.sources).toBe(1);
		expect(bars.find((b) => b.node.owner === "unit:caddy")?.outPct).toBe(0);
	});
});
