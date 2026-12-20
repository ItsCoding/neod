import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoOverrideContext } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { device, devices, HOME, topology } from "./fixtures";
import { NetworkGraph } from "./NetworkGraph";
import { graphViewStore } from "./view-store";

const api = vi.hoisted(() => ({
	lan: {
		setPosition: { mutate: vi.fn() },
		resetLayout: { mutate: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const access = vi.hoisted(() => ({
	current: null as null | {
		levels: Record<string, string>;
	},
}));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => access.current,
}));

const go = vi.fn();

function stubWidth(width: number) {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(private readonly cb: ResizeObserverCallback) {}
			observe(target: Element) {
				this.cb(
					[
						{
							target,
							contentRect: { width, height: 0 },
						} as ResizeObserverEntry,
					],
					this as unknown as ResizeObserver,
				);
			}
			unobserve() {}
			disconnect() {}
		},
	);
}

function show(
	t = HOME,
	props: { positions?: Record<string, { x: number; y: number }> } = {},
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<GoOverrideContext.Provider value={go}>
					<NetworkGraph
						topology={t}
						positions={props.positions ?? {}}
						internet="up"
					/>
				</GoOverrideContext.Provider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const nodeEl = (c: HTMLElement, id: string) => {
	const el = c.querySelector<SVGGElement>(`[data-node="${id}"]`);
	if (!el) throw new Error(`no node ${id}`);
	return el;
};
const at = (el: Element) => ({
	x: Number(el.getAttribute("data-x")),
	y: Number(el.getAttribute("data-y")),
});
const press = (el: Element, x: number, y: number) =>
	fireEvent.pointerDown(el, { clientX: x, clientY: y, pointerId: 1 });
const moveTo = (el: Element, x: number, y: number) =>
	fireEvent.pointerMove(el, { clientX: x, clientY: y, pointerId: 1 });
const release = (el: Element, x: number, y: number) =>
	fireEvent.pointerUp(el, { clientX: x, clientY: y, pointerId: 1 });

beforeEach(() => {
	vi.resetAllMocks();
	access.current = null;
	graphViewStore.reset();
	stubWidth(1000);
	api.lan.setPosition.mutate.mockResolvedValue(undefined);
	api.lan.resetLayout.mutate.mockResolvedValue(undefined);
});

afterEach(() => vi.unstubAllGlobals());

describe("NetworkGraph", () => {
	it("draws a node per layout node with its label", () => {
		const { container } = show();
		for (const label of [
			"Internet",
			"Router",
			"neo-host",
			"Laptop",
			"Gaming PC",
			"Bridged machines",
			"Web server",
			"media",
			"Tailnet",
			"phone",
		])
			expect(screen.getByText(label)).toBeTruthy();
		expect(container.querySelectorAll("[data-node]")).toHaveLength(10);
	});

	it("draws a name from the network as text, never as markup", () => {
		const evil = device({
			mac: "aa:bb:cc:00:00:99",
			displayName: "<img src=x onerror=alert(1)>",
		});
		const { container } = show(topology({ devices: [evil] }));
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("svg")?.textContent).toContain("<img src=x");
	});

	it("saves a moved node once, with the coordinates it was dropped at", async () => {
		const { container } = show();
		const neo = nodeEl(container, "neo");
		const before = at(neo);
		press(neo, 100, 100);
		moveTo(neo, 130, 120);
		moveTo(neo, 160, 140);
		expect(api.lan.setPosition.mutate).not.toHaveBeenCalled();
		release(neo, 160, 140);
		await waitFor(() =>
			expect(api.lan.setPosition.mutate).toHaveBeenCalledTimes(1),
		);
		const after = at(nodeEl(container, "neo"));
		expect(after.x).toBeGreaterThan(before.x);
		expect(after.y).toBeGreaterThan(before.y);
		expect(api.lan.setPosition.mutate).toHaveBeenCalledWith({
			id: "neo",
			x: after.x,
			y: after.y,
		});
		expect(go).not.toHaveBeenCalled();
	});

	it("opens a node's page on a click and does not move it", () => {
		const { container } = show();
		const laptop = nodeEl(container, "device:aa:bb:cc:00:00:01");
		press(laptop, 50, 50);
		release(laptop, 51, 50);
		expect(go).toHaveBeenCalledWith(
			"/network/devices/aa%3Abb%3Acc%3A00%3A00%3A01",
		);
		expect(api.lan.setPosition.mutate).not.toHaveBeenCalled();
	});

	it("opens a node with Enter", () => {
		show();
		const link = screen.getByRole("link", { name: /Laptop/ });
		fireEvent.keyDown(link, { key: "Enter" });
		expect(go).toHaveBeenCalledWith(
			"/network/devices/aa%3Abb%3Acc%3A00%3A00%3A01",
		);
	});

	it("makes every node focusable", () => {
		const { container } = show();
		for (const el of container.querySelectorAll("[data-node]"))
			expect(el.getAttribute("tabindex")).toBe("0");
	});

	it("at view level: no dragging and no Reset layout, clicks still open", () => {
		access.current = { levels: { network: "view" } };
		const { container } = show();
		expect(screen.queryByRole("button", { name: "Reset layout" })).toBeNull();
		const neo = nodeEl(container, "neo");
		const before = at(neo);
		press(neo, 100, 100);
		moveTo(neo, 200, 200);
		release(neo, 200, 200);
		expect(at(nodeEl(container, "neo"))).toEqual(before);
		expect(api.lan.setPosition.mutate).not.toHaveBeenCalled();
		const laptop = nodeEl(container, "device:aa:bb:cc:00:00:01");
		press(laptop, 10, 10);
		release(laptop, 10, 10);
		expect(go).toHaveBeenCalledTimes(1);
	});

	it("allows changes at full level", () => {
		access.current = { levels: { network: "full" } };
		show();
		expect(screen.getByRole("button", { name: "Reset layout" })).toBeTruthy();
	});

	it("Reset layout calls the mutation", async () => {
		show();
		fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
		await waitFor(() =>
			expect(api.lan.resetLayout.mutate).toHaveBeenCalledTimes(1),
		);
	});

	it("shows the error when a position could not be saved and puts the node back", async () => {
		api.lan.setPosition.mutate.mockRejectedValue(new Error("Refused."));
		const { container } = show();
		const neo = nodeEl(container, "neo");
		const before = at(neo);
		press(neo, 0, 0);
		moveTo(neo, 80, 0);
		release(neo, 80, 0);
		expect(await screen.findByRole("alert")).toBeTruthy();
		await waitFor(() => expect(at(nodeEl(container, "neo"))).toEqual(before));
	});

	it("starts from saved positions", () => {
		const { container } = show(HOME, {
			positions: { neo: { x: 777, y: 333 } },
		});
		expect(at(nodeEl(container, "neo"))).toEqual({ x: 777, y: 333 });
	});

	it("lays out left to right in a wide container and top to bottom in a narrow one", () => {
		const wide = show();
		const a = at(nodeEl(wide.container, "internet"));
		const b = at(nodeEl(wide.container, "router"));
		expect(b.x).toBeGreaterThan(a.x);
		expect(b.y).toBe(a.y);
		wide.unmount();
		stubWidth(400);
		const narrow = show();
		const c = at(nodeEl(narrow.container, "internet"));
		const d = at(nodeEl(narrow.container, "router"));
		expect(d.y).toBeGreaterThan(c.y);
		expect(d.x).toBe(c.x);
	});

	it("folds a big group and expands it on click", () => {
		const { container } = show(topology({ devices: devices(20) }));
		expect(container.querySelectorAll('[data-node^="device:"]')).toHaveLength(
			11,
		);
		const more = screen.getByText("+9");
		expect(more).toBeTruthy();
		const node = nodeEl(container, "more:lan");
		press(node, 5, 5);
		release(node, 5, 5);
		expect(container.querySelectorAll('[data-node^="device:"]')).toHaveLength(
			20,
		);
		expect(screen.queryByText("+9")).toBeNull();
	});

	it("zooms with the buttons and fits again", () => {
		const { container } = show();
		const box = () =>
			(container.querySelector("svg")?.getAttribute("viewBox") ?? "")
				.split(" ")
				.map(Number);
		const w0 = box()[2] as number;
		fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
		const w1 = box()[2] as number;
		expect(w1).toBeLessThan(w0);
		fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
		fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
		expect(box()[2] as number).toBeGreaterThan(w1);
		fireEvent.click(screen.getByRole("button", { name: "Fit" }));
		expect(box()[2]).toBe(w0);
	});

	it("keeps pan, zoom and opened groups when the map is shown again", () => {
		const t = topology({ devices: devices(20) });
		const first = show(t);
		fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
		const node = nodeEl(first.container, "more:lan");
		press(node, 5, 5);
		release(node, 5, 5);
		const viewBox = first.container
			.querySelector("svg")
			?.getAttribute("viewBox");
		first.unmount();
		const again = show(t);
		expect(again.container.querySelector("svg")?.getAttribute("viewBox")).toBe(
			viewBox,
		);
		expect(
			again.container.querySelectorAll('[data-node^="device:"]'),
		).toHaveLength(20);
	});

	it("explains the dashed line in a legend", () => {
		show();
		const legend = screen.getByRole("list", { name: "Lines on the map" });
		expect(legend.textContent).toMatch(/Connected/);
		expect(legend.textContent).toMatch(/Cut off from the LAN/);
	});

	it("says in a toast that the layout was reset", async () => {
		show();
		fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
		expect(await screen.findByText("Layout reset")).toBeTruthy();
	});

	it("magnifies a small network up to 1.4 when it is fitted", () => {
		const { container } = show(topology({ devices: [] }));
		const w = Number(
			(container.querySelector("svg")?.getAttribute("viewBox") ?? "").split(
				" ",
			)[2],
		);
		// the viewBox is the size of the canvas divided by the zoom: 1000 px at k = 1.4 is about 714 units
		expect(w).toBeLessThan(1000);
		expect(w).toBeGreaterThanOrEqual(1000 / 1.4 - 1);
	});

	it("pans when the background is dragged", () => {
		const { container } = show();
		const svg = container.querySelector("svg") as SVGSVGElement;
		const x0 = Number((svg.getAttribute("viewBox") ?? "").split(" ")[0]);
		press(svg, 200, 200);
		moveTo(svg, 150, 200);
		release(svg, 150, 200);
		const x1 = Number((svg.getAttribute("viewBox") ?? "").split(" ")[0]);
		expect(x1).toBeGreaterThan(x0);
	});
});
