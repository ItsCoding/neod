import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	hydrateLayout,
	parseLayout,
	serializeLayout,
} from "@/features/desktop/persistence";
import {
	createInitialState,
	type OpenInput,
	reduce,
} from "@/features/desktop/reducer";
import type { Rect } from "@/features/desktop/types";
import { appKeyOf } from "@/features/native/nav-model";

const mocks = vi.hoisted(() => ({ detach: vi.fn(), kill: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: { sessions: { kill: { mutate: mocks.kill } } },
	},
}));

const area: Rect = { x: 0, y: 0, w: 1200, h: 700 };
const open = (key: string, href: string): OpenInput => ({
	app: "terminal",
	key,
	title: key,
	href,
	size: { w: 600, h: 400 },
});

/** A layout saved before the Terminal was one window: a window per session and one for the sessions list. */
const savedBefore = () => {
	let state = createInitialState(area);
	for (const [key, href] of [
		["terminal:abc", "/terminal/abc"],
		["terminal", "/terminal/sessions"],
		["terminal:def", "/terminal/def"],
	] as const)
		state = reduce(state, { type: "open", input: open(key, href) });
	const layout = parseLayout(serializeLayout(state, []));
	if (!layout) throw new Error("layout does not parse");
	return layout;
};

describe("restoring a layout saved before the Terminal was one window", () => {
	beforeEach(() => {
		localStorage.clear();
		mocks.detach.mockReset();
		mocks.kill.mockReset();
	});

	it("leaves one Terminal window, the top-most one, keyed `terminal`", () => {
		const { state } = hydrateLayout(savedBefore(), {
			area,
			// the desktop shell's own re-key
			keyOf: (win) => (win.href && appKeyOf(win.href, "desktop")) || win.key,
		});
		const windows = state.order.map((id) => state.windows[id]);
		expect(windows).toHaveLength(1);
		expect(windows[0]?.key).toBe("terminal");
		expect(windows[0]?.href).toBe("/terminal/def");
	});

	it("keeps the open tabs of this browser and kills or detaches no session", () => {
		const tabs = JSON.stringify(["abc", "def", "ghi"]);
		localStorage.setItem("neo-terminal-tabs", tabs);
		hydrateLayout(savedBefore(), {
			area,
			keyOf: (win) => (win.href && appKeyOf(win.href, "desktop")) || win.key,
		});
		expect(localStorage.getItem("neo-terminal-tabs")).toBe(tabs);
		expect(mocks.kill).not.toHaveBeenCalled();
		expect(mocks.detach).not.toHaveBeenCalled();
	});
});
