import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appKeyOf } from "@/features/native/nav-model";
import {
	hydrateLayout,
	LAYOUT_KEY,
	LEGACY_LAYOUT_KEY,
	loadLayout,
	parseLayout,
	SAVE_DELAY_MS,
	serializeLayout,
	startLayoutWriter,
} from "./persistence";
import { createInitialState, type OpenInput, reduce } from "./reducer";
import { createDesktopStore, createSignal } from "./store";
import type { DesktopState, Rect } from "./types";

const area: Rect = { x: 0, y: 0, w: 1200, h: 700 };

const input = (key: string, extra: Partial<OpenInput> = {}): OpenInput => ({
	app: key.split(":")[0] ?? key,
	key,
	title: key,
	size: { w: 600, h: 400 },
	...extra,
});

function layoutState(): DesktopState {
	let s = createInitialState(area);
	s = reduce(s, { type: "open", input: input("a", { href: "/a" }) });
	s = reduce(s, { type: "open", input: input("b", { svc: "route1" }) });
	s = reduce(s, { type: "open", input: input("c") });
	const idOf = (key: string) =>
		Object.values(s.windows).find((w) => w.key === key)?.id ?? "";
	s = reduce(s, { type: "toggleMaximize", id: idOf("a") });
	s = reduce(s, { type: "tile", id: idOf("b"), zone: "left" });
	s = reduce(s, { type: "minimize", id: idOf("c") });
	return s;
}

describe("persistence round trip", () => {
	it("restores order, state, bounds and hrefs", () => {
		const before = layoutState();
		const raw = serializeLayout(before, ["notes", "counter"]);
		const layout = parseLayout(raw);
		expect(layout).not.toBeNull();
		if (!layout) return;
		const { state, pins } = hydrateLayout(layout, { area });
		expect(pins).toEqual(["notes", "counter"]);
		const keys = (s: DesktopState) => s.order.map((id) => s.windows[id]?.key);
		expect(keys(state)).toEqual(keys(before));
		const find = (key: string) =>
			Object.values(state.windows).find((w) => w.key === key);
		expect(find("a")?.state).toBe("maximized");
		expect(find("a")?.href).toBe("/a");
		expect(find("b")?.state).toBe("tiled");
		expect(find("b")?.tile).toEqual({ x: 0, y: 0, w: 0.5, h: 1 });
		expect(find("b")?.svc).toBe("route1");
		expect(find("c")?.state).toBe("minimized");
	});

	it("restores a minimized window as chrome only", () => {
		const layout = parseLayout(serializeLayout(layoutState(), []));
		if (!layout) throw new Error("layout");
		const { state } = hydrateLayout(layout, { area });
		const c = Object.values(state.windows).find((w) => w.key === "c");
		expect(c?.mountedOnce).toBe(false);
		const shown = Object.values(state.windows).find((w) => w.key === "a");
		expect(shown?.mountedOnce).toBe(true);
	});

	it("focuses the top window that is not minimized", () => {
		const layout = parseLayout(serializeLayout(layoutState(), []));
		if (!layout) throw new Error("layout");
		const { state } = hydrateLayout(layout, { area });
		expect(state.focused).not.toBeNull();
		expect(state.windows[state.focused ?? ""]?.state).not.toBe("minimized");
	});

	it("re-clamps bounds to the current viewport", () => {
		let s = createInitialState(area);
		s = reduce(s, {
			type: "open",
			input: input("a", { bounds: { x: 900, y: 500, w: 600, h: 400 } }),
		});
		const layout = parseLayout(serializeLayout(s, []));
		if (!layout) throw new Error("layout");
		const small: Rect = { x: 0, y: 0, w: 700, h: 400 };
		const { state } = hydrateLayout(layout, { area: small });
		const bounds = Object.values(state.windows)[0]?.bounds;
		expect(bounds?.x).toBeLessThanOrEqual(700 - 48);
		expect(bounds?.y).toBeLessThanOrEqual(400 - 38);
		expect(bounds?.w).toBeLessThanOrEqual(700);
	});

	it("recomputes maximized and tiled bounds for the new area", () => {
		const layout = parseLayout(serializeLayout(layoutState(), []));
		if (!layout) throw new Error("layout");
		const next: Rect = { x: 0, y: 0, w: 1000, h: 600 };
		const { state } = hydrateLayout(layout, { area: next });
		const find = (key: string) =>
			Object.values(state.windows).find((w) => w.key === key);
		expect(find("a")?.bounds).toEqual(next);
		expect(find("b")?.bounds).toEqual({ x: 0, y: 0, w: 500, h: 600 });
	});

	it("drops windows the context says are gone", () => {
		const layout = parseLayout(serializeLayout(layoutState(), []));
		if (!layout) throw new Error("layout");
		const { state } = hydrateLayout(layout, {
			area,
			isValid: (w) => w.key !== "b",
		});
		expect(
			Object.values(state.windows)
				.map((w) => w.key)
				.sort(),
		).toEqual(["a", "c"]);
		// ids stay unique and sequential
		expect(Object.keys(state.windows)).toEqual(["w1", "w2"]);
	});

	it("uses the min size of the app", () => {
		const layout = parseLayout(serializeLayout(layoutState(), []));
		if (!layout) throw new Error("layout");
		const { state } = hydrateLayout(layout, {
			area,
			minOf: () => ({ w: 123, h: 77 }),
		});
		expect(Object.values(state.windows)[0]?.min).toEqual({ w: 123, h: 77 });
	});

	it("a tiled window without a zone becomes a normal window", () => {
		const raw = JSON.stringify({
			v: 1,
			windows: [
				{
					app: "a",
					key: "a",
					href: null,
					svc: null,
					title: "A",
					bounds: { x: 10, y: 10, w: 400, h: 300 },
					state: "tiled",
					tile: null,
					restore: null,
				},
			],
		});
		const layout = parseLayout(raw);
		if (!layout) throw new Error("layout");
		const { state } = hydrateLayout(layout, { area });
		expect(Object.values(state.windows)[0]?.state).toBe("normal");
	});
});

describe("the sidebar state of a window", () => {
	it("is stored and comes back per window (true, false and 'by width')", () => {
		let s = createInitialState(area);
		s = reduce(s, { type: "open", input: input("a", { href: "/a" }) });
		s = reduce(s, { type: "open", input: input("b", { href: "/b" }) });
		s = reduce(s, { type: "open", input: input("c", { href: "/c" }) });
		const idOf = (key: string) =>
			Object.values(s.windows).find((w) => w.key === key)?.id ?? "";
		s = reduce(s, { type: "setSidebar", id: idOf("a"), open: false });
		s = reduce(s, { type: "setSidebar", id: idOf("b"), open: true });
		const layout = parseLayout(serializeLayout(s, []));
		if (!layout) throw new Error("layout does not parse");
		const { state } = hydrateLayout(layout, { area });
		const sidebarOf = (key: string) =>
			Object.values(state.windows).find((w) => w.key === key)?.sidebar;
		expect(sidebarOf("a")).toBe(false);
		expect(sidebarOf("b")).toBe(true);
		expect(sidebarOf("c")).toBeNull();
	});

	it("a layout stored before the sidebar existed hydrates with 'by width'", () => {
		const raw = JSON.stringify({
			v: 1,
			windows: [
				{
					app: "docker",
					key: "docker",
					href: "/docker",
					svc: null,
					title: "Docker",
					bounds: { x: 10, y: 10, w: 600, h: 400 },
					state: "normal",
					tile: null,
					restore: null,
				},
			],
		});
		const layout = parseLayout(raw);
		expect(layout).not.toBeNull();
		if (!layout) return;
		const { state } = hydrateLayout(layout, { area });
		expect(Object.values(state.windows)[0]?.sidebar).toBeNull();
	});

	it("reads a sidebar value that is not true, false or null as by width", () => {
		const raw = JSON.stringify({
			v: 1,
			windows: [
				{
					app: "docker",
					key: "docker",
					href: null,
					svc: null,
					title: "Docker",
					bounds: { x: 10, y: 10, w: 600, h: 400 },
					state: "normal",
					tile: null,
					restore: null,
					sidebar: "yes",
				},
			],
		});
		expect(parseLayout(raw)?.windows[0]?.sidebar).toBeNull();
	});
});

describe("re-keying a stored layout (one window per native app)", () => {
	const stored = (windows: { app: string; key: string; href: string }[]) => {
		let s = createInitialState(area);
		for (const w of windows) {
			s = reduce(s, {
				type: "open",
				input: input(w.key, { app: w.app, href: w.href }),
			});
		}
		const layout = parseLayout(serializeLayout(s, []));
		if (!layout) throw new Error("layout does not parse");
		return layout;
	};
	const nativeMachines = (win: { href: string | null; key: string }) =>
		win.href
			? (appKeyOf(win.href, "desktop", (app) => app === "machines") ?? win.key)
			: win.key;

	it("windows that end up on one key collapse to the top-most one, with its href", () => {
		const layout = stored([
			{ app: "machines", key: "machines", href: "/machines" },
			{ app: "docker", key: "docker", href: "/docker" },
			{ app: "machines", key: "machine:a", href: "/machines/a/hardware" },
		]);
		const { state } = hydrateLayout(layout, { area, keyOf: nativeMachines });
		const windows = state.order.map((id) => state.windows[id]);
		expect(windows.map((w) => [w?.key, w?.href])).toEqual([
			["docker", "/docker"],
			["machines", "/machines/a/hardware"],
		]);
		expect(state.focused).toBe(state.order.at(-1));
	});

	it("keeps the stacking of the windows that stay", () => {
		const layout = stored([
			{ app: "machines", key: "machine:a", href: "/machines/a" },
			{ app: "docker", key: "docker", href: "/docker" },
			{ app: "machines", key: "machine:b", href: "/machines/b" },
			{ app: "notes", key: "notes", href: "/notes" },
		]);
		const { state } = hydrateLayout(layout, { area, keyOf: nativeMachines });
		expect(state.order.map((id) => state.windows[id]?.key)).toEqual([
			"docker",
			"machines",
			"notes",
		]);
		expect(state.windows[state.order[1] ?? ""]?.href).toBe("/machines/b");
	});

	it("leaves the windows of an app that is not native alone", () => {
		const layout = stored([
			{ app: "docker", key: "stack:a", href: "/docker/a" },
			{ app: "docker", key: "stack:b", href: "/docker/b" },
		]);
		const { state } = hydrateLayout(layout, {
			area,
			keyOf: (win) =>
				(win.href && appKeyOf(win.href, "desktop", () => false)) || win.key,
		});
		expect(state.order.map((id) => state.windows[id]?.key)).toEqual([
			"stack:a",
			"stack:b",
		]);
	});

	it("without a re-key function two windows with one key keep the top-most one", () => {
		const layout = stored([
			{ app: "a", key: "x", href: "/one" },
			{ app: "a", key: "y", href: "/two" },
		]);
		const edited = {
			...layout,
			windows: layout.windows.map((w) => ({ ...w, key: "same" })),
		};
		const { state } = hydrateLayout(edited, { area });
		expect(state.order).toHaveLength(1);
		expect(state.windows[state.order[0] ?? ""]?.href).toBe("/two");
	});
});

describe("schema rejection", () => {
	const good = {
		app: "a",
		key: "a",
		href: null,
		svc: null,
		title: "A",
		bounds: { x: 0, y: 0, w: 400, h: 300 },
		state: "normal",
		tile: null,
		restore: null,
	};

	it.each([
		["nothing stored", null],
		["not json", "{nope"],
		["a string", JSON.stringify("x")],
		["another version", JSON.stringify({ v: 3, windows: [] })],
		["no windows", JSON.stringify({ v: 1 })],
	])("rejects %s", (_name, raw) => {
		expect(parseLayout(raw)).toBeNull();
	});

	it.each([
		["a non-finite bound", { bounds: { x: 0, y: 0, w: "400", h: 300 } }],
		["an overlong href", { href: `/${"x".repeat(3000)}` }],
		["no key", { key: "" }],
	])("leaves out only the window with %s", (_name, damage) => {
		for (const v of [1, 2]) {
			const raw = JSON.stringify({
				v,
				windows: [{ ...good, key: "bad", ...damage }, null, good],
			});
			expect(parseLayout(raw)?.windows.map((w) => w.key)).toEqual(["a"]);
		}
	});

	it.each([
		["an unknown state", { state: "floating" }],
		["an unknown tile zone", { tile: "middle", state: "tiled" }],
		[
			"a place outside the desktop",
			{ tile: { x: 0.8, y: 0, w: 0.5, h: 1 }, state: "tiled" },
		],
	])("keeps a window with %s as a normal one", (_name, damage) => {
		const layout = parseLayout(
			JSON.stringify({ v: 2, windows: [{ ...good, ...damage }] }),
		);
		if (!layout) throw new Error("layout");
		const { state } = hydrateLayout(layout, { area });
		expect(Object.values(state.windows).map((w) => w.state)).toEqual([
			"normal",
		]);
	});

	it("keeps the top-most windows of more than the desktop holds", () => {
		const layout = parseLayout(
			JSON.stringify({
				v: 2,
				windows: Array.from({ length: 30 }, (_, i) => ({
					...good,
					key: `k${i}`,
				})),
			}),
		);
		expect(layout?.windows).toHaveLength(24);
		expect(layout?.windows.at(-1)?.key).toBe("k29");
	});

	it("reads the old key once, and never writes it", () => {
		const stored = new Map<string, string>([
			[
				LEGACY_LAYOUT_KEY,
				JSON.stringify({
					v: 1,
					windows: [{ ...good, state: "tiled", tile: "br" }],
				}),
			],
		]);
		const storage = { getItem: (key: string) => stored.get(key) ?? null };
		const old = loadLayout(storage, { area });
		expect(Object.values(old?.state.windows ?? {})[0]?.tile).toEqual({
			x: 0.5,
			y: 0.5,
			w: 0.5,
			h: 0.5,
		});
		// A new layout wins over the old one, also an empty one; a broken new one falls back.
		stored.set(LAYOUT_KEY, JSON.stringify({ v: 2, windows: [] }));
		expect(loadLayout(storage, { area })?.state.order).toEqual([]);
		stored.set(LAYOUT_KEY, "{broken");
		expect(loadLayout(storage, { area })?.state.order).toHaveLength(1);
		expect(LAYOUT_KEY).not.toBe(LEGACY_LAYOUT_KEY);
	});

	it("accepts a valid layout without pins", () => {
		expect(
			parseLayout(JSON.stringify({ v: 1, windows: [good] })),
		).not.toBeNull();
	});

	it("loadLayout returns null for broken storage and for a throwing getItem", () => {
		expect(loadLayout({ getItem: () => "garbage" }, { area })).toBeNull();
		expect(
			loadLayout(
				{
					getItem: () => {
						throw new Error("blocked");
					},
				},
				{ area },
			),
		).toBeNull();
	});

	it("never stores page data or tickets: only the layout fields", () => {
		const raw = serializeLayout(layoutState(), ["notes"]);
		const parsed = JSON.parse(raw) as { windows: Record<string, unknown>[] };
		for (const win of parsed.windows) {
			expect(Object.keys(win).sort()).toEqual(
				[
					"app",
					"before",
					"bounds",
					"desk",
					"href",
					"key",
					"restore",
					"sidebar",
					"state",
					"svc",
					"tile",
					"title",
				].sort(),
			);
		}
	});
});

describe("layout writer", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	function setup() {
		const store = createDesktopStore(createInitialState(area));
		const pins = createSignal<readonly string[]>([]);
		const setItem = vi.fn();
		const stop = startLayoutWriter({ setItem }, store, pins);
		return { store, pins, setItem, stop };
	}

	it("writes once, 500 ms after the last change", () => {
		const { store, setItem, stop } = setup();
		store.dispatch({ type: "open", input: input("a") });
		vi.advanceTimersByTime(SAVE_DELAY_MS - 1);
		store.dispatch({ type: "open", input: input("b") });
		vi.advanceTimersByTime(SAVE_DELAY_MS - 1);
		expect(setItem).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(setItem).toHaveBeenCalledTimes(1);
		expect(setItem.mock.calls[0]?.[0]).toBe(LAYOUT_KEY);
		stop();
	});

	it("writes immediately on pagehide", () => {
		const { store, setItem, stop } = setup();
		store.dispatch({ type: "open", input: input("a") });
		window.dispatchEvent(new Event("pagehide"));
		expect(setItem).toHaveBeenCalledTimes(1);
		stop();
	});

	it("does not write for changes that are not layout (badge)", () => {
		const { store, setItem, stop } = setup();
		store.dispatch({ type: "open", input: input("a") });
		vi.advanceTimersByTime(SAVE_DELAY_MS);
		setItem.mockClear();
		const id = store.getState().order[0] ?? "";
		store.dispatch({ type: "setBadge", id, badge: 4 });
		vi.advanceTimersByTime(SAVE_DELAY_MS * 2);
		expect(setItem).not.toHaveBeenCalled();
		stop();
	});

	it("saves pin changes", () => {
		const { pins, setItem, stop } = setup();
		pins.set(["notes"]);
		vi.advanceTimersByTime(SAVE_DELAY_MS);
		expect(setItem).toHaveBeenCalledTimes(1);
		expect(String(setItem.mock.calls[0]?.[1])).toContain('"pins":["notes"]');
		stop();
	});

	it("flushes a pending write when stopped and then stays quiet", () => {
		const { store, setItem, stop } = setup();
		store.dispatch({ type: "open", input: input("a") });
		stop();
		expect(setItem).toHaveBeenCalledTimes(1);
		store.dispatch({ type: "open", input: input("b") });
		vi.advanceTimersByTime(SAVE_DELAY_MS * 2);
		expect(setItem).toHaveBeenCalledTimes(1);
	});

	it("survives a full storage", () => {
		const store = createDesktopStore(createInitialState(area));
		const pins = createSignal<readonly string[]>([]);
		const stop = startLayoutWriter(
			{
				setItem: () => {
					throw new Error("quota");
				},
			},
			store,
			pins,
		);
		store.dispatch({ type: "open", input: input("a") });
		expect(() => vi.advanceTimersByTime(SAVE_DELAY_MS)).not.toThrow();
		stop();
	});
});
