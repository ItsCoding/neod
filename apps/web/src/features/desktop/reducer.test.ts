import { describe, expect, it } from "vitest";
import { ZONES } from "./layouts";
import { MAX_WINDOWS } from "./limits";
import {
	type Action,
	canOpen,
	createInitialState,
	type OpenInput,
	reduce,
} from "./reducer";
import type { DesktopState, Rect } from "./types";

const area: Rect = { x: 0, y: 0, w: 1200, h: 700 };

const input = (key: string, extra: Partial<OpenInput> = {}): OpenInput => ({
	app: key.split(":")[0] ?? key,
	key,
	title: key,
	size: { w: 600, h: 400 },
	min: { w: 300, h: 200 },
	...extra,
});

function run(state: DesktopState, ...actions: Action[]) {
	return actions.reduce(reduce, state);
}

const fresh = () => createInitialState(area);
const open = (state: DesktopState, key: string, extra?: Partial<OpenInput>) =>
	reduce(state, { type: "open", input: input(key, extra) });
const win = (state: DesktopState, key: string) => {
	const found = Object.values(state.windows).find((w) => w.key === key);
	if (!found) throw new Error(`no window ${key}`);
	return found;
};

describe("open", () => {
	it("creates a focused window on top", () => {
		const s = run(open(fresh(), "a"), { type: "open", input: input("b") });
		expect(s.order).toHaveLength(2);
		expect(s.focused).toBe(win(s, "b").id);
		expect(s.order.at(-1)).toBe(win(s, "b").id);
	});

	it("cascades new windows", () => {
		const s = open(open(fresh(), "a"), "b");
		expect(win(s, "b").bounds.x).toBeGreaterThan(win(s, "a").bounds.x);
		expect(win(s, "b").bounds.y).toBeGreaterThan(win(s, "a").bounds.y);
	});

	it("focuses the existing window of a single-instance key instead of creating one", () => {
		let s = open(fresh(), "a");
		s = open(s, "b");
		s = open(s, "a");
		expect(s.order).toHaveLength(2);
		expect(s.focused).toBe(win(s, "a").id);
		expect(s.order.at(-1)).toBe(win(s, "a").id);
	});

	it("updates the href of the window it focuses", () => {
		let s = open(fresh(), "a", { href: "/a/1" });
		s = open(s, "a", { href: "/a/2" });
		expect(win(s, "a").href).toBe("/a/2");
	});

	it("restores a minimized window it focuses", () => {
		let s = open(fresh(), "a");
		s = run(s, { type: "minimize", id: win(s, "a").id });
		expect(win(s, "a").state).toBe("minimized");
		s = open(s, "a");
		expect(win(s, "a").state).toBe("normal");
		expect(s.focused).toBe(win(s, "a").id);
	});

	it("always creates a window for multi-instance apps", () => {
		let s = open(fresh(), "files:1", { single: false, app: "files" });
		s = open(s, "files:1", { single: false, app: "files" });
		expect(s.order).toHaveLength(2);
	});

	it("stops at the window limit but still focuses an existing key", () => {
		let s = fresh();
		for (let i = 0; i < MAX_WINDOWS; i++) s = open(s, `app:${i}`);
		expect(s.order).toHaveLength(MAX_WINDOWS);
		expect(canOpen(s, input("one-more"))).toBe(false);
		expect(open(s, "one-more")).toBe(s);
		expect(canOpen(s, input("app:3"))).toBe(true);
		expect(open(s, "app:3").focused).toBe(win(s, "app:3").id);
	});

	it("gives every window a unique id, also after closes", () => {
		let s = open(open(fresh(), "a"), "b");
		s = run(s, { type: "close", id: win(s, "a").id });
		s = open(s, "c");
		const ids = Object.keys(s.windows);
		expect(new Set(ids).size).toBe(ids.length);
	});
});

describe("focus and z-order", () => {
	it("raises the focused window", () => {
		let s = open(open(open(fresh(), "a"), "b"), "c");
		s = run(s, { type: "focus", id: win(s, "a").id });
		expect(s.order.map((id) => s.windows[id]?.key)).toEqual(["b", "c", "a"]);
		expect(s.focused).toBe(win(s, "a").id);
	});

	it("returns the same state when nothing changes", () => {
		const s = open(open(fresh(), "a"), "b");
		expect(reduce(s, { type: "focus", id: win(s, "b").id })).toBe(s);
	});

	it("ignores unknown ids", () => {
		const s = open(fresh(), "a");
		expect(reduce(s, { type: "focus", id: "nope" })).toBe(s);
		expect(reduce(s, { type: "close", id: "nope" })).toBe(s);
		expect(reduce(s, { type: "minimize", id: "nope" })).toBe(s);
	});

	it("blur clears the focus without changing the order", () => {
		const s = open(open(fresh(), "a"), "b");
		const blurred = reduce(s, { type: "blur" });
		expect(blurred.focused).toBeNull();
		expect(blurred.order).toBe(s.order);
	});
});

describe("close", () => {
	it("focuses the next window in z-order", () => {
		let s = open(open(open(fresh(), "a"), "b"), "c");
		s = run(s, { type: "close", id: win(s, "c").id });
		expect(s.focused).toBe(win(s, "b").id);
	});

	it("skips minimized windows when choosing the next focus", () => {
		let s = open(open(open(fresh(), "a"), "b"), "c");
		s = run(
			s,
			{ type: "minimize", id: win(s, "b").id },
			{ type: "close", id: win(s, "c").id },
		);
		expect(s.focused).toBe(win(s, "a").id);
	});

	it("leaves the focus alone when a background window closes", () => {
		let s = open(open(fresh(), "a"), "b");
		s = run(s, { type: "close", id: win(s, "a").id });
		expect(s.focused).toBe(win(s, "b").id);
	});

	it("has no focus when the last window closes", () => {
		let s = open(fresh(), "a");
		s = run(s, { type: "close", id: win(s, "a").id });
		expect(s.focused).toBeNull();
		expect(s.order).toEqual([]);
	});
});

describe("minimize, maximize, tile and restore round trips", () => {
	it("minimize moves the focus on and restore brings the window back on top", () => {
		let s = open(open(fresh(), "a"), "b");
		const b = win(s, "b").id;
		s = run(s, { type: "minimize", id: b });
		expect(s.focused).toBe(win(s, "a").id);
		s = run(s, { type: "restore", id: b });
		expect(win(s, "b").state).toBe("normal");
		expect(s.focused).toBe(b);
	});

	it("a window minimized while maximized returns maximized", () => {
		let s = open(fresh(), "a");
		const id = win(s, "a").id;
		s = run(
			s,
			{ type: "toggleMaximize", id },
			{ type: "minimize", id },
			{ type: "restore", id },
		);
		expect(win(s, "a").state).toBe("maximized");
		expect(win(s, "a").bounds).toEqual(area);
	});

	it("maximize and un-maximize give back the original bounds", () => {
		let s = open(fresh(), "a");
		const id = win(s, "a").id;
		const original = win(s, "a").bounds;
		s = run(s, { type: "toggleMaximize", id });
		expect(win(s, "a").state).toBe("maximized");
		expect(win(s, "a").bounds).toEqual(area);
		expect(win(s, "a").restore).toEqual(original);
		s = run(s, { type: "toggleMaximize", id });
		expect(win(s, "a").state).toBe("normal");
		expect(win(s, "a").bounds).toEqual(original);
		expect(win(s, "a").restore).toBeNull();
	});

	it("tiling keeps the pre-tile bounds across tile changes and maximize", () => {
		let s = open(fresh(), "a");
		const id = win(s, "a").id;
		const original = win(s, "a").bounds;
		s = run(s, { type: "tile", id, zone: "left" });
		expect(win(s, "a").state).toBe("tiled");
		expect(win(s, "a").bounds).toEqual({ x: 0, y: 0, w: 600, h: 700 });
		s = run(s, { type: "tile", id, zone: "right" });
		expect(win(s, "a").restore).toEqual(original);
		s = run(s, { type: "toggleMaximize", id });
		expect(win(s, "a").restore).toEqual(original);
		s = run(s, { type: "restore", id });
		expect(win(s, "a").bounds).toEqual(original);
		expect(win(s, "a").state).toBe("normal");
	});

	it("tiling the same zone again restores the window", () => {
		let s = open(fresh(), "a");
		const id = win(s, "a").id;
		const original = win(s, "a").bounds;
		s = run(
			s,
			{ type: "tile", id, zone: "left" },
			{ type: "tile", id, zone: "left" },
		);
		expect(win(s, "a").state).toBe("normal");
		expect(win(s, "a").bounds).toEqual(original);
	});

	it("tiles into quarters", () => {
		let s = open(fresh(), "a");
		s = run(s, { type: "tile", id: win(s, "a").id, zone: "br" });
		expect(win(s, "a").bounds).toEqual({ x: 600, y: 350, w: 600, h: 350 });
	});

	it("snapping into a place again keeps the window there; the tile keys take it out", () => {
		let s = open(fresh(), "a");
		const id = win(s, "a").id;
		const original = win(s, "a").bounds;
		const third = { x: 1 / 3, y: 0, w: 1 / 3, h: 1 };
		s = run(
			s,
			{ type: "snap", id, place: third },
			{ type: "snap", id, place: third },
		);
		expect(win(s, "a").state).toBe("tiled");
		expect(win(s, "a").bounds).toEqual({ x: 400, y: 0, w: 400, h: 700 });
		expect(win(s, "a").restore).toEqual(original);
		// A narrower browser keeps the window in its third.
		s = run(s, { type: "viewport", area: { x: 0, y: 0, w: 900, h: 600 } });
		expect(win(s, "a").bounds).toEqual({ x: 300, y: 0, w: 300, h: 600 });
	});

	it("a moved border changes the places of snapped windows only", () => {
		let s = open(open(open(fresh(), "a"), "b"), "c");
		s = run(
			s,
			{ type: "tile", id: win(s, "a").id, zone: "left" },
			{ type: "tile", id: win(s, "b").id, zone: "right" },
			{ type: "focus", id: win(s, "c").id },
		);
		const before = win(s, "c").bounds;
		s = run(s, {
			type: "places",
			places: {
				[win(s, "a").id]: { x: 0, y: 0, w: 0.75, h: 1 },
				[win(s, "b").id]: { x: 0.75, y: 0, w: 0.25, h: 1 },
				[win(s, "c").id]: { x: 0, y: 0, w: 1, h: 1 },
			},
		});
		expect(win(s, "a").bounds.w).toBe(900);
		expect(win(s, "b").bounds).toEqual({ x: 900, y: 0, w: 300, h: 700 });
		expect(win(s, "c").bounds).toEqual(before);
		expect(s.focused).toBe(win(s, "c").id);
	});

	it("the max zone maximizes", () => {
		let s = open(fresh(), "a");
		s = run(s, { type: "tile", id: win(s, "a").id, zone: "max" });
		expect(win(s, "a").state).toBe("maximized");
	});

	it("a manual move makes a tiled window normal again", () => {
		let s = open(fresh(), "a");
		const id = win(s, "a").id;
		s = run(
			s,
			{ type: "tile", id, zone: "left" },
			{ type: "moveTo", id, bounds: { x: 50, y: 50, w: 400, h: 300 } },
		);
		expect(win(s, "a").state).toBe("normal");
		expect(win(s, "a").tile).toBeNull();
		expect(win(s, "a").restore).toBeNull();
	});

	it("moveTo clamps to the area and the minimum size", () => {
		let s = open(fresh(), "a");
		const id = win(s, "a").id;
		s = run(s, {
			type: "moveTo",
			id,
			bounds: { x: 99999, y: 99999, w: 10, h: 10 },
		});
		const bounds = win(s, "a").bounds;
		expect(bounds.w).toBe(300);
		expect(bounds.x).toBe(1200 - 48);
		expect(bounds.y).toBe(700 - 38);
	});

	it("restoring a minimized window that was tiled keeps the tile", () => {
		let s = open(fresh(), "a");
		const id = win(s, "a").id;
		s = run(
			s,
			{ type: "tile", id, zone: "right" },
			{ type: "minimize", id },
			{ type: "focus", id },
		);
		expect(win(s, "a").state).toBe("tiled");
		expect(win(s, "a").tile).toEqual(ZONES.right);
	});
});

describe("viewport re-clamp", () => {
	it("pulls a window back into a smaller viewport", () => {
		let s = open(fresh(), "a", { bounds: { x: 900, y: 500, w: 600, h: 400 } });
		s = run(s, { type: "viewport", area: { x: 0, y: 0, w: 800, h: 500 } });
		const b = win(s, "a").bounds;
		expect(b.x).toBeLessThanOrEqual(800 - 48);
		expect(b.y).toBeLessThanOrEqual(500 - 38);
		expect(b.w).toBeLessThanOrEqual(800);
	});

	it("recomputes maximized and tiled windows from the new area", () => {
		let s = open(open(fresh(), "a"), "b");
		s = run(
			s,
			{ type: "toggleMaximize", id: win(s, "a").id },
			{ type: "tile", id: win(s, "b").id, zone: "right" },
		);
		const next: Rect = { x: 0, y: 0, w: 1000, h: 600 };
		s = run(s, { type: "viewport", area: next });
		expect(win(s, "a").bounds).toEqual(next);
		expect(win(s, "b").bounds).toEqual({ x: 500, y: 0, w: 500, h: 600 });
	});

	it("recomputes minimized windows for the state they return to", () => {
		let s = open(fresh(), "a");
		const id = win(s, "a").id;
		s = run(s, { type: "toggleMaximize", id }, { type: "minimize", id });
		const next: Rect = { x: 0, y: 0, w: 900, h: 500 };
		s = run(s, { type: "viewport", area: next });
		expect(win(s, "a").bounds).toEqual(next);
	});

	it("is a no-op for the same area", () => {
		const s = open(fresh(), "a");
		expect(reduce(s, { type: "viewport", area })).toBe(s);
	});

	it("restores the pre-maximize bounds clamped to the new area", () => {
		let s = open(fresh(), "a", { bounds: { x: 700, y: 400, w: 400, h: 250 } });
		const id = win(s, "a").id;
		s = run(
			s,
			{ type: "toggleMaximize", id },
			{ type: "viewport", area: { x: 0, y: 0, w: 600, h: 400 } },
			{ type: "toggleMaximize", id },
		);
		const b = win(s, "a").bounds;
		expect(b.x).toBeLessThanOrEqual(600 - 48);
		expect(b.y).toBeLessThanOrEqual(400 - 38);
	});
});

describe("navigate (re-key)", () => {
	it("changes the href and key of the window", () => {
		let s = open(fresh(), "terminal");
		s = run(s, {
			type: "navigate",
			id: win(s, "terminal").id,
			href: "/terminal/t1",
			key: "terminal:t1",
		});
		expect(win(s, "terminal:t1").href).toBe("/terminal/t1");
	});

	it("focuses the other window and closes this one when the new key already exists", () => {
		let s = open(open(fresh(), "terminal"), "terminal:t1");
		const transient = win(s, "terminal").id;
		const existing = win(s, "terminal:t1").id;
		s = run(s, {
			type: "navigate",
			id: transient,
			href: "/terminal/t1",
			key: "terminal:t1",
		});
		expect(s.windows[transient]).toBeUndefined();
		expect(s.focused).toBe(existing);
	});
});

describe("cycle", () => {
	it("walks the windows in opening order and wraps", () => {
		let s = open(open(open(fresh(), "a"), "b"), "c");
		expect(s.focused).toBe(win(s, "c").id);
		s = run(s, { type: "cycle", dir: 1 });
		expect(s.focused).toBe(win(s, "a").id);
		s = run(s, { type: "cycle", dir: 1 });
		expect(s.focused).toBe(win(s, "b").id);
		s = run(s, { type: "cycle", dir: -1 }, { type: "cycle", dir: -1 });
		expect(s.focused).toBe(win(s, "c").id);
	});

	it("skips minimized windows", () => {
		let s = open(open(open(fresh(), "a"), "b"), "c");
		s = run(s, { type: "minimize", id: win(s, "a").id });
		s = run(s, { type: "cycle", dir: 1 });
		expect(s.focused).toBe(win(s, "b").id);
	});

	it("does nothing without windows", () => {
		const s = fresh();
		expect(reduce(s, { type: "cycle", dir: 1 })).toBe(s);
	});
});

describe("small actions", () => {
	it("setTitle, setBadge and setChromeless change only the window and are no-ops when equal", () => {
		const s = open(fresh(), "a");
		const id = win(s, "a").id;
		const titled = reduce(s, { type: "setTitle", id, title: "New" });
		expect(win(titled, "a").title).toBe("New");
		expect(reduce(titled, { type: "setTitle", id, title: "New" })).toBe(titled);
		expect(win(reduce(s, { type: "setBadge", id, badge: 3 }), "a").badge).toBe(
			3,
		);
		expect(
			win(reduce(s, { type: "setChromeless", id, chromeless: true }), "a")
				.chromeless,
		).toBe(true);
	});

	it("a window starts with its sidebar on 'by width' (null); setSidebar sets it for that window only and is a no-op when equal", () => {
		const s = open(open(fresh(), "a"), "b");
		const a = win(s, "a").id;
		expect(win(s, "a").sidebar).toBeNull();
		const closed = reduce(s, { type: "setSidebar", id: a, open: false });
		expect(win(closed, "a").sidebar).toBe(false);
		expect(win(closed, "b").sidebar).toBeNull();
		expect(reduce(closed, { type: "setSidebar", id: a, open: false })).toBe(
			closed,
		);
		expect(
			win(reduce(closed, { type: "setSidebar", id: a, open: true }), "a")
				.sidebar,
		).toBe(true);
		expect(reduce(s, { type: "setSidebar", id: "nope", open: true })).toBe(s);
	});

	it("changing one window keeps the identity of the others", () => {
		const s = open(open(fresh(), "a"), "b");
		const next = reduce(s, {
			type: "moveTo",
			id: win(s, "a").id,
			bounds: { x: 10, y: 10, w: 400, h: 300 },
		});
		expect(next.windows[win(s, "b").id]).toBe(s.windows[win(s, "b").id]);
	});

	it("bring all to front keeps the order of shown windows above minimized ones", () => {
		let s = open(open(open(fresh(), "a"), "b"), "c");
		s = run(s, { type: "minimize", id: win(s, "c").id });
		s = run(s, { type: "bringAllToFront" });
		expect(s.order.map((id) => s.windows[id]?.key)).toEqual(["c", "a", "b"]);
	});
});
