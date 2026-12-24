import { describe, expect, it } from "vitest";
import { MAX_DESKS } from "./limits";
import { hydrateLayout, parseLayout, serializeLayout } from "./persistence";
import {
	type Action,
	createInitialState,
	type OpenInput,
	reduce,
} from "./reducer";
import type { DesktopState, Rect, Win } from "./types";

const area: Rect = { x: 0, y: 0, w: 1200, h: 700 };

const input = (key: string, extra: Partial<OpenInput> = {}): OpenInput => ({
	app: key,
	key,
	title: key,
	size: { w: 600, h: 400 },
	...extra,
});

const run = (state: DesktopState, ...actions: Action[]) =>
	actions.reduce(reduce, state);

const open = (state: DesktopState, key: string) =>
	reduce(state, { type: "open", input: input(key) });

const win = (state: DesktopState, key: string): Win => {
	const found = Object.values(state.windows).find((w) => w.key === key);
	if (!found) throw new Error(`no window ${key}`);
	return found;
};
const focusedKey = (state: DesktopState) =>
	state.focused ? state.windows[state.focused]?.key : null;

/** Desktop 1 with a and b, desktop 2 with c; desktop 1 is shown. */
function two(): DesktopState {
	let s = open(open(createInitialState(area), "a"), "b");
	s = run(s, { type: "addDesk", go: true });
	s = open(s, "c");
	return run(s, { type: "gotoDesk", desk: 1 });
}

describe("desktops in the window manager", () => {
	it("starts with one, adds up to eight and shows the new one when asked", () => {
		let s = createInitialState(area);
		expect(s.desks).toEqual([1]);
		s = run(s, { type: "addDesk", go: false });
		expect([s.desks, s.desk]).toEqual([[1, 2], 1]);
		for (let i = 0; i < 20; i++) s = run(s, { type: "addDesk", go: true });
		expect(s.desks).toHaveLength(MAX_DESKS);
		expect(s.desk).toBe(s.desks.at(-1));
	});

	it("focuses only windows of the shown desktop", () => {
		const s = two();
		expect(focusedKey(s)).toBe("b");
		const there = run(s, { type: "gotoDesk", desk: 2 });
		expect(focusedKey(there)).toBe("c");
		expect(
			focusedKey(run(there, { type: "close", id: win(there, "c").id })),
		).toBeNull();
		expect(focusedKey(run(s, { type: "minimize", id: win(s, "b").id }))).toBe(
			"a",
		);
		expect(focusedKey(run(s, { type: "cycle", dir: 1 }))).toBe("a");
		expect(
			focusedKey(run(s, { type: "cycle", dir: 1 }, { type: "cycle", dir: 1 })),
		).toBe("b");
	});

	it("goes to a window that is opened again elsewhere, and opens new ones here", () => {
		let s = open(two(), "c");
		expect([s.desk, focusedKey(s), s.order.length]).toEqual([2, "c", 3]);
		s = open(s, "d");
		expect(win(s, "d").desk).toBe(2);
	});

	it("moves windows without following them", () => {
		let s = two();
		s = run(s, { type: "moveToDesk", ids: [win(s, "b").id], desk: 2 });
		expect([s.desk, win(s, "b").desk, focusedKey(s)]).toEqual([1, 2, "a"]);
		// On top of what was there.
		expect(s.order.at(-1)).toBe(win(s, "b").id);
		s = run(s, { type: "moveToDesk", ids: [win(s, "a").id], desk: "new" });
		expect([s.desks, win(s, "a").desk, focusedKey(s)]).toEqual([
			[1, 2, 3],
			3,
			null,
		]);
		// A target that does not exist, and a new one past eight, change nothing.
		expect(run(s, { type: "moveToDesk", ids: [win(s, "a").id], desk: 9 })).toBe(
			s,
		);
		for (let i = 0; i < 8; i++) s = run(s, { type: "addDesk", go: false });
		expect(
			run(s, { type: "moveToDesk", ids: [win(s, "a").id], desk: "new" }),
		).toBe(s);
	});

	it("takes a carried window along", () => {
		const s = run(two(), {
			type: "carry",
			id: win(two(), "a").id,
			desk: 2,
		});
		expect([s.desk, win(s, "a").desk, focusedKey(s)]).toEqual([2, 2, "a"]);
	});

	it("closes a desktop by moving its windows to the one on the left, the first to the next", () => {
		let s = two();
		s = run(s, { type: "removeDesk", desk: 2 });
		expect([s.desks, s.desk, win(s, "c").desk]).toEqual([[1], 1, 1]);
		expect(Object.keys(s.windows)).toHaveLength(3);
		s = run(two(), { type: "removeDesk", desk: 1 });
		expect([s.desks, s.desk]).toEqual([[2], 2]);
		expect(Object.values(s.windows).every((w) => w.desk === 2)).toBe(true);
		// The last desktop stays.
		expect(run(s, { type: "removeDesk", desk: 2 })).toBe(s);
	});

	it("does not move the view when a window out of sight hands over to another one", () => {
		let s = two();
		// c (on desktop 2) navigates onto the key of a (desktop 1) while desktop 1 is shown, and the other way round.
		s = run(s, {
			type: "navigate",
			id: win(s, "c").id,
			href: "/a",
			key: "a",
		});
		expect([s.desk, s.order.length]).toEqual([1, 2]);
		let t = two();
		t = run(t, { type: "gotoDesk", desk: 2 });
		t = run(t, {
			type: "navigate",
			id: win(t, "a").id,
			href: "/c",
			key: "c",
		});
		expect([t.desk, t.order.length]).toEqual([2, 2]);
	});
});

describe("desktops in the stored layout", () => {
	const roundTrip = (state: DesktopState) => {
		const layout = parseLayout(serializeLayout(state, []));
		if (!layout) throw new Error("layout");
		return hydrateLayout(layout, { area }).state;
	};

	it("comes back with every window on its desktop and the same one shown", () => {
		let s = run(two(), { type: "addDesk", go: false });
		s = run(s, { type: "gotoDesk", desk: 2 });
		const back = roundTrip(s);
		expect([back.desks, back.desk]).toEqual([[1, 2, 3], 2]);
		expect([win(back, "a").desk, win(back, "c").desk]).toEqual([1, 2]);
		expect(focusedKey(back)).toBe("c");
		// A new desktop after a reload gets an id of its own.
		expect(run(back, { type: "addDesk", go: false }).desks).toEqual([
			1, 2, 3, 4,
		]);
	});

	it("keeps the order of the desktops after one in the middle was closed", () => {
		let s = run(two(), { type: "addDesk", go: true });
		s = open(s, "d");
		s = run(s, { type: "removeDesk", desk: 2 });
		const back = roundTrip(s);
		expect([back.desks, back.desk]).toEqual([[1, 2], 2]);
		expect([win(back, "c").desk, win(back, "d").desk]).toEqual([1, 2]);
	});

	it.each([
		["desktop counts that are nonsense", { desks: 99, desk: -4 }, [1, 2], 1],
		["a shown desktop that is not there", { desks: 2, desk: 7 }, [1, 2], 1],
		["a window on a desktop past the count", { desks: 1, desk: 1 }, [1, 2], 2],
	])("never strands the view with %s", (_name, extra, desks, shown) => {
		const stored = JSON.parse(serializeLayout(two(), []));
		const layout = parseLayout(JSON.stringify({ ...stored, ...extra }));
		if (!layout) throw new Error("layout");
		const { state } = hydrateLayout(layout, { area });
		expect([state.desks, state.desk]).toEqual([desks, shown]);
		expect(Object.values(state.windows)).toHaveLength(3);
	});

	it("reads a window with a broken desktop as on the first one", () => {
		const stored = JSON.parse(serializeLayout(two(), []));
		stored.windows[2].desk = "x";
		const layout = parseLayout(JSON.stringify(stored));
		if (!layout) throw new Error("layout");
		expect(
			Object.values(hydrateLayout(layout, { area }).state.windows).map(
				(w) => w.desk,
			),
		).toEqual([1, 1, 1]);
	});

	it("puts a layout of before on one desktop", () => {
		const layout = parseLayout(
			JSON.stringify({
				v: 1,
				windows: [
					{
						app: "a",
						key: "a",
						href: null,
						svc: null,
						title: "A",
						bounds: { x: 0, y: 0, w: 400, h: 300 },
						state: "normal",
						tile: null,
						restore: null,
					},
				],
			}),
		);
		if (!layout) throw new Error("layout");
		const { state } = hydrateLayout(layout, { area });
		expect([state.desks, state.desk, win(state, "a").desk]).toEqual([
			[1],
			1,
			1,
		]);
	});
});
