import { beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialState, reduce } from "@/features/desktop/reducer";
import {
	addTab,
	dropUnknown,
	MAX_TABS,
	moveTab,
	OLD_TABS_KEY,
	openTab,
	ownerOf,
	parseTerminalWindows,
	pruneTerminalWindows,
	pruneWindows,
	readTerminalWindows,
	removeTab,
	reorderTab,
	resolveTerminalHref,
	subscribeTerminalWindows,
	type TerminalWindows,
	terminalWindows,
	updateTerminalWindows,
	WINDOWS_KEY,
} from "./windows";

/** A session id as the server makes them: ten characters of [a-z0-9]. */
const id = (n: number) => `s${String(n).padStart(9, "0")}`;
const A = id(1);
const B = id(2);
const C = id(3);

const stored = (windows: Record<string, string[]>) =>
	JSON.stringify({
		v: 1,
		windows: Object.fromEntries(
			Object.entries(windows).map(([key, tabs]) => [key, { tabs }]),
		),
	});

describe("parseTerminalWindows", () => {
	it("seeds the main window from the old tab list when there is no new one", () => {
		expect(parseTerminalWindows(null, JSON.stringify([A, B]))).toEqual({
			main: [A, B],
		});
	});

	// The old list had no cap and kept the ids of killed sessions for good: a cut here could take a running tab.
	it("takes over the whole old list and reads a long one back as it is", () => {
		const long = Array.from({ length: MAX_TABS + 7 }, (_, i) => id(i + 10));
		expect(parseTerminalWindows(null, JSON.stringify(long)).main).toEqual(long);
		expect(parseTerminalWindows(stored({ main: long }), null).main).toEqual(
			long,
		);
	});

	it("does not seed once the new key exists", () => {
		expect(
			parseTerminalWindows(stored({ main: [C] }), JSON.stringify([A])),
		).toEqual({ main: [C] });
	});

	it.each([
		"not json",
		"[]",
		"null",
		'{"v":2,"windows":{}}',
		'{"v":1,"windows":[]}',
	])("gives empty lists for %s", (raw) => {
		expect(parseTerminalWindows(raw, JSON.stringify([A]))).toEqual({});
	});

	it("keeps only session ids, once each, and valid window names", () => {
		const raw = stored({
			main: [A, "../etc", A, B],
			"Not An Instance": [C],
		});
		expect(parseTerminalWindows(raw, null)).toEqual({ main: [A, B] });
	});

	it("keeps a session that is in two lists in the first window, main first", () => {
		const raw = stored({ w1: [A, B], main: [B, C] });
		expect(parseTerminalWindows(raw, null)).toEqual({
			main: [B, C],
			w1: [A],
		});
	});

	it("caps the number of windows", () => {
		const windows = Object.fromEntries(
			Array.from({ length: 60 }, (_, i) => [`w${i}`, [id(100 + i)]]),
		);
		// A bound against garbage only: the lists are kept to 24 by `pruneWindows`, which knows which are open.
		expect(
			Object.keys(parseTerminalWindows(stored(windows), null)),
		).toHaveLength(48);
	});
});

describe("one session, one window", () => {
	const lists: TerminalWindows = { main: [A, B], w1: [C] };

	it("addTab appends, keeps a tab where it is and takes it from other windows", () => {
		expect(addTab(lists, "main", id(4)).main).toEqual([A, B, id(4)]);
		expect(addTab(lists, "main", A)).toBe(lists);
		expect(addTab(lists, "w1", A)).toEqual({ main: [B], w1: [C, A] });
	});

	it("addTab into a full window lets the oldest tab go", () => {
		const full = { main: Array.from({ length: MAX_TABS }, (_, i) => id(i)) };
		const next = addTab(full, "main", id(99)).main ?? [];
		expect(next).toHaveLength(MAX_TABS);
		expect(next[0]).toBe(id(1));
		expect(next.at(-1)).toBe(id(99));
	});

	it("addTab into a full window lets ended sessions go before running ones, never the added one", () => {
		const full = { main: Array.from({ length: MAX_TABS }, (_, i) => id(i)) };
		const ended = new Set([id(3), id(9), id(99)]);
		const next = addTab(full, "main", id(99), ended).main ?? [];
		expect(next).toEqual([...full.main.filter((s) => s !== id(3)), id(99)]);
		// a list that is far over: every ended one goes, then the oldest
		const long = {
			main: Array.from({ length: MAX_TABS + 4 }, (_, i) => id(i)),
		};
		expect(addTab(long, "main", id(99), ended).main).toEqual(
			[...long.main.filter((s) => !ended.has(s)), id(99)].slice(-MAX_TABS),
		);
	});

	it("ignores what is not a session id", () => {
		expect(addTab(lists, "main", "nope")).toBe(lists);
	});

	it("moveTab moves to the end or before a tab, and drops an emptied window", () => {
		expect(moveTab(lists, C, "main")).toEqual({ main: [A, B, C] });
		expect(moveTab(lists, C, "main", B)).toEqual({ main: [A, C, B] });
		expect(moveTab(lists, A, "w2")).toEqual({
			main: [B],
			w1: [C],
			w2: [A],
		});
	});

	it("moveTab leaves everything when the target window is full", () => {
		const full = {
			main: Array.from({ length: MAX_TABS }, (_, i) => id(i + 10)),
			w1: [A],
		};
		expect(moveTab(full, A, "main")).toBe(full);
	});

	it("removeTab takes one tab; the main list stays when empty", () => {
		expect(removeTab(lists, "w1", C)).toEqual({ main: [A, B] });
		expect(removeTab({ main: [A] }, "main", A)).toEqual({ main: [] });
		expect(removeTab(lists, "w1", A)).toBe(lists);
	});

	it("reorderTab puts a tab before another, or at the end", () => {
		const three = { main: [A, B, C] };
		expect(reorderTab(three, "main", C, A).main).toEqual([C, A, B]);
		expect(reorderTab(three, "main", A, null).main).toEqual([B, C, A]);
		expect(reorderTab(three, "main", A, B)).toBe(three);
		expect(reorderTab(three, "main", id(9), A)).toBe(three);
	});

	it("ownerOf names the window a session is in", () => {
		expect(ownerOf(lists, C)).toBe("w1");
		expect(ownerOf(lists, id(9))).toBeUndefined();
	});

	it("openTab stays with the window that holds the session, if that window is open", () => {
		expect(openTab(lists, C, "main", ["main", "w1"])).toEqual({
			lists,
			window: "w1",
		});
		// its window is gone: the session moves to the one asked for
		expect(openTab(lists, C, "main", ["main"])).toEqual({
			lists: { main: [A, B, C] },
			window: "main",
		});
	});

	it("pruneWindows lets lists go only beyond the limit, the oldest first, never main or an open one", () => {
		const four = { main: [A], w3: [B], w1: [C], w2: [id(4)] };
		expect(pruneWindows(four, [])).toBe(four);
		expect(pruneWindows(four, ["w1"], 3)).toEqual({
			main: [A],
			w3: [B],
			w1: [C],
		});
		expect(pruneWindows(four, [], 2)).toEqual({ main: [A], w3: [B] });
	});

	it("dropUnknown takes away the tabs of sessions that are gone", () => {
		expect(dropUnknown(lists, "main", new Set([B])).main).toEqual([B]);
		expect(dropUnknown(lists, "main", new Set([A, B]))).toBe(lists);
	});
});

describe("the stored lists", () => {
	beforeEach(() => localStorage.clear());

	it("reads what the old tab list held and never writes the old key", () => {
		const old = JSON.stringify([A]);
		localStorage.setItem(OLD_TABS_KEY, old);
		expect(readTerminalWindows()).toEqual({ main: [A] });
		updateTerminalWindows((lists) => addTab(lists, "main", B));
		expect(readTerminalWindows()).toEqual({ main: [A, B] });
		expect(localStorage.getItem(OLD_TABS_KEY)).toBe(old);
		expect(localStorage.getItem(WINDOWS_KEY)).toBe(stored({ main: [A, B] }));
	});

	it("returns the same object while nothing changed, and tells its listeners when something did", () => {
		const first = readTerminalWindows();
		expect(readTerminalWindows()).toBe(first);
		const listener = vi.fn();
		const off = subscribeTerminalWindows(listener);
		updateTerminalWindows((lists) => lists);
		expect(listener).not.toHaveBeenCalled();
		updateTerminalWindows((lists) => addTab(lists, "w1", A));
		expect(listener).toHaveBeenCalledTimes(1);
		off();
		updateTerminalWindows((lists) => addTab(lists, "w1", B));
		expect(listener).toHaveBeenCalledTimes(1);
	});

	// Another browser tab of neod shares these lists and may show a window that this one does not have.
	it("pruneTerminalWindows keeps the list of a window that is not open here", () => {
		localStorage.setItem(WINDOWS_KEY, stored({ main: [A], w1: [B] }));
		pruneTerminalWindows([]);
		expect(readTerminalWindows()).toEqual({ main: [A], w1: [B] });
	});
});

describe("the Terminal windows of the desktop", () => {
	beforeEach(() => localStorage.clear());

	/** A desktop with these windows, bottom to top. */
	const desktop = (...keys: string[]) => {
		let state = createInitialState({ x: 0, y: 0, w: 1200, h: 700 });
		for (const key of keys)
			state = reduce(state, {
				type: "open",
				input: {
					app: key.startsWith("files") ? "files" : "terminal",
					key,
					title: key,
				},
			});
		return state;
	};

	it("names them by their keys, the main window first and then by the age of their tokens", () => {
		// After a reload the ids follow the stacking order; the numbers ("Window 2") must not.
		const state = desktop("terminal:wb2", "files", "terminal:wa1", "terminal");
		expect(terminalWindows(state.windows)).toEqual([
			{ name: "main", id: "w4" },
			{ name: "wa1", id: "w3" },
			{ name: "wb2", id: "w1" },
		]);
	});

	const resolve = (href: string, ...keys: string[]) =>
		resolveTerminalHref(href, desktop(...keys));

	it("sends a link to a window of the shown desktop before one elsewhere", () => {
		let state = desktop("terminal", "terminal:w1");
		// w1 was focused last, then moved to another desktop.
		state = reduce(state, {
			type: "moveToDesk",
			ids: ["w2"],
			desk: "new",
		});
		expect(resolveTerminalHref("/terminal", state)).toBe("/terminal");
		state = reduce(state, { type: "gotoDesk", desk: 2 });
		expect(resolveTerminalHref("/terminal", state)).toBe(
			"/terminal?instance=w1",
		);
	});

	it("sends a link to a session to the window that holds it", () => {
		updateTerminalWindows((lists) => addTab(lists, "w1", A));
		expect(resolve(`/terminal/${A}`, "terminal:w1", "terminal")).toBe(
			`/terminal/${A}?instance=w1`,
		);
		updateTerminalWindows((lists) => addTab(lists, "main", A));
		expect(
			resolve(
				`/terminal/${A}?instance=w1&history=true`,
				"terminal",
				"terminal:w1",
			),
		).toBe(`/terminal/${A}?history=true`);
	});

	it("sends every other link to the last focused Terminal window", () => {
		updateTerminalWindows((lists) => addTab(lists, "w9", A));
		// the window that held it is gone
		expect(resolve(`/terminal/${A}`, "terminal", "terminal:w1", "files")).toBe(
			`/terminal/${A}?instance=w1`,
		);
		expect(
			resolve("/terminal/new?target=web01", "terminal:w1", "terminal"),
		).toBe("/terminal/new?target=web01");
		expect(resolve("/terminal/sessions", "terminal:w1")).toBe(
			"/terminal/sessions?instance=w1",
		);
	});

	it("keeps a link that names an open window, and uses the main one when none is open", () => {
		expect(
			resolve("/terminal/sessions?instance=w1", "terminal:w1", "terminal"),
		).toBe("/terminal/sessions?instance=w1");
		expect(resolve("/terminal/sessions?instance=w7", "files")).toBe(
			"/terminal/sessions",
		);
	});
});
