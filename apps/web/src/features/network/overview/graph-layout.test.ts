import { describe, expect, it } from "vitest";
import { devices, EMPTY, HOME, topology } from "./fixtures";
import { type GraphOrientation, layoutGraph } from "./graph-layout";

const opts = (over: Partial<Parameters<typeof layoutGraph>[1]> = {}) => ({
	orientation: "lr" as GraphOrientation,
	saved: {},
	expanded: new Set<string>(),
	internet: "up" as const,
	...over,
});

const node = (l: ReturnType<typeof layoutGraph>, id: string) => {
	const n = l.nodes.find((x) => x.id === id);
	if (!n) throw new Error(`no node ${id}`);
	return n;
};

describe("layoutGraph", () => {
	it("gives the same output for the same input", () => {
		expect(layoutGraph(HOME, opts())).toEqual(layoutGraph(HOME, opts()));
	});

	it("has only Internet, the router and neod for an empty topology", () => {
		const l = layoutGraph(EMPTY, opts({ internet: "down" }));
		expect(l.nodes.map((n) => n.id)).toEqual(["internet", "router", "neo"]);
		expect(l.edges).toEqual([
			{ from: "internet", to: "router" },
			{ from: "router", to: "neo" },
		]);
		expect(node(l, "internet").state).toBe("down");
	});

	it("builds the tree: LAN devices and neod under the router, segments and networks under neod", () => {
		const l = layoutGraph(HOME, opts());
		const ids = l.nodes.map((n) => n.id);
		expect(ids).toEqual(
			expect.arrayContaining([
				"internet",
				"router",
				"neo",
				"device:aa:bb:cc:00:00:01",
				"device:00:11:22:00:00:01",
				"seg:bridged",
				"vm:web",
				"docker:media",
				"seg:tailnet",
				"peer:phone",
			]),
		);
		// The gateway is the router node, not a device node.
		expect(ids).not.toContain("device:aa:aa:aa:00:00:01");
		const parentOf = (id: string) =>
			l.edges.find((e) => e.to === id)?.from ?? null;
		expect(parentOf("router")).toBe("internet");
		expect(parentOf("neo")).toBe("router");
		expect(parentOf("device:aa:bb:cc:00:00:01")).toBe("router");
		expect(parentOf("seg:bridged")).toBe("neo");
		expect(parentOf("vm:web")).toBe("seg:bridged");
		expect(parentOf("docker:media")).toBe("neo");
		expect(parentOf("seg:tailnet")).toBe("neo");
		expect(parentOf("peer:phone")).toBe("seg:tailnet");
	});

	it("does not draw a machine twice (as a LAN device and as a VM)", () => {
		const t = topology({
			...HOME,
			devices: [
				...HOME.devices,
				{
					...(HOME.devices[1] as (typeof HOME.devices)[number]),
					mac: "52:54:00:00:00:01",
					displayName: "Web server",
					vm: { name: "web" },
				},
			],
		});
		const l = layoutGraph(t, opts());
		expect(l.nodes.some((n) => n.id === "device:52:54:00:00:00:01")).toBe(
			false,
		);
		expect(l.nodes.some((n) => n.id === "vm:web")).toBe(true);
	});

	it("links devices to their page with the MAC percent-encoded, and Internet to Connectivity", () => {
		const l = layoutGraph(HOME, opts());
		expect(node(l, "device:aa:bb:cc:00:00:01").href).toBe(
			"/network/devices/aa%3Abb%3Acc%3A00%3A00%3A01",
		);
		expect(node(l, "internet").href).toBe("/network/connectivity");
	});

	it("marks sleeping devices off and orders children online first, then by name", () => {
		const l = layoutGraph(HOME, opts());
		expect(node(l, "device:00:11:22:00:00:01").state).toBe("off");
		const kids = l.edges.filter((e) => e.from === "router").map((e) => e.to);
		expect(kids).toEqual([
			"neo",
			"device:aa:bb:cc:00:00:01",
			"device:00:11:22:00:00:01",
		]);
	});

	it("swaps the axes for a top-to-bottom layout", () => {
		const lr = layoutGraph(HOME, opts({ orientation: "lr" }));
		const tb = layoutGraph(HOME, opts({ orientation: "tb" }));
		const a = node(lr, "router");
		const b = node(tb, "router");
		// Levels run along x in lr and along y in tb.
		expect(node(lr, "internet").x).toBeLessThan(a.x);
		expect(node(lr, "internet").y).toBe(a.y);
		expect(node(tb, "internet").y).toBeLessThan(b.y);
		expect(node(tb, "internet").x).toBe(b.x);
		// The siblings of one level spread across the flow.
		const lrYs = new Set(
			lr.nodes
				.filter((n) => n.kind === "device" || n.kind === "neo")
				.map((n) => n.y),
		);
		const tbXs = new Set(
			tb.nodes
				.filter((n) => n.kind === "device" || n.kind === "neo")
				.map((n) => n.x),
		);
		expect(lrYs.size).toBe(3);
		expect(tbXs.size).toBe(3);
		expect(lr.width).toBeGreaterThan(lr.height);
	});

	it("folds 20 LAN devices into 11 and a +9 node", () => {
		const l = layoutGraph(topology({ devices: devices(20) }), opts());
		const lan = l.nodes.filter((n) => n.kind === "device");
		expect(lan).toHaveLength(11);
		const more = node(l, "more:lan");
		expect(more.kind).toBe("more");
		expect(more.label).toBe("+9");
		expect(more.count).toBe(9);
		// The first 11 by name.
		expect(lan.map((n) => n.label)).toEqual(
			devices(11).map((d) => d.displayName),
		);
	});

	it("keeps exactly 12 devices unfolded", () => {
		const l = layoutGraph(topology({ devices: devices(12) }), opts());
		expect(l.nodes.filter((n) => n.kind === "device")).toHaveLength(12);
		expect(l.nodes.some((n) => n.kind === "more")).toBe(false);
	});

	it("shows all 20 when the group is expanded", () => {
		const l = layoutGraph(
			topology({ devices: devices(20) }),
			opts({ expanded: new Set(["more:lan"]) }),
		);
		expect(l.nodes.filter((n) => n.kind === "device")).toHaveLength(20);
		expect(l.nodes.some((n) => n.kind === "more")).toBe(false);
	});

	it("lets a saved position win, for a node and for a device's own position", () => {
		const base = layoutGraph(HOME, opts());
		const l = layoutGraph(
			HOME,
			opts({
				saved: { neo: { x: 500, y: 400 }, "vm:web": { x: -5, y: 7 } },
			}),
		);
		expect(node(l, "neo")).toMatchObject({ x: 500, y: 400 });
		expect(node(l, "vm:web")).toMatchObject({ x: -5, y: 7 });
		expect(node(l, "router")).toMatchObject({
			x: node(base, "router").x,
			y: node(base, "router").y,
		});
		const withOwn = topology({
			devices: [
				{
					...(HOME.devices[1] as (typeof HOME.devices)[number]),
					graphX: 11,
					graphY: 22,
				},
			],
		});
		const own = layoutGraph(withOwn, opts());
		expect(node(own, "device:aa:bb:cc:00:00:01")).toMatchObject({
			x: 11,
			y: 22,
		});
	});

	it("marks the edge to a Docker network blocked when it cannot reach the LAN", () => {
		const l = layoutGraph(HOME, opts());
		expect(l.edges.find((e) => e.to === "docker:media")).toEqual({
			from: "neo",
			to: "docker:media",
			blocked: true,
		});
		expect(node(l, "docker:media").sub).toBe("3 containers · ✗ LAN");
		const open = layoutGraph(
			topology({
				inside: {
					bridgedVms: [],
					natVms: [],
					docker: [
						{ network: "web", stack: null, containers: 1, lanBlocked: false },
					],
				},
			}),
			opts(),
		);
		expect(open.edges.find((e) => e.to === "docker:web")).toEqual({
			from: "neo",
			to: "docker:web",
		});
	});

	it("keeps ids valid for the position store (no whitespace)", () => {
		const l = layoutGraph(
			topology({ tailnet: [{ name: "my phone", ips: [] }] }),
			opts(),
		);
		for (const n of l.nodes) expect(n.id).not.toMatch(/\s/);
	});

	it("sizes the canvas to contain every node", () => {
		const l = layoutGraph(HOME, opts());
		for (const n of l.nodes) {
			expect(n.x).toBeLessThan(l.width);
			expect(n.y).toBeLessThan(l.height);
		}
	});
});
