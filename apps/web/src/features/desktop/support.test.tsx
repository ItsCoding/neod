import { act, render, screen } from "@testing-library/react";
import { Component, type ReactNode, Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeChange } from "./announce";
import { Clock, formatClock } from "./Clock";
import { lazyApp, resetLazyApps } from "./lazy";
import { DEFAULT_PREFS, loadPrefs, PREFS_KEY, savePrefs } from "./prefs";
import { createInitialState, type OpenInput, reduce } from "./reducer";
import type { AppDef } from "./registry";
import { createController, createDesktopStore, useChromeState } from "./store";

function Hello() {
	return <p>hello</p>;
}

/** Catches the error a rejected lazy import throws. */
class Catch extends Component<
	{ children: ReactNode },
	{ error: string | null }
> {
	state = { error: null as string | null };
	static getDerivedStateFromError(error: Error) {
		return { error: error.message };
	}
	render() {
		return this.state.error
			? `caught: ${this.state.error}`
			: this.props.children;
	}
}

const renders = { count: 0 };
function Probe({ store }: { store: ReturnType<typeof createDesktopStore> }) {
	const state = useChromeState(store);
	renders.count += 1;
	return <span data-testid="n">{state.order.length}</span>;
}

const area = { x: 0, y: 0, w: 1200, h: 700 };
const input = (key: string): OpenInput => ({ app: key, key, title: key });

describe("describeChange", () => {
	const base = createInitialState(area);
	const opened = reduce(base, { type: "open", input: input("Notes") });
	const id = opened.focused ?? "";

	it("names opened, minimized, restored and closed windows", () => {
		expect(describeChange(base, opened)).toBe("Notes opened");
		const min = reduce(opened, { type: "minimize", id });
		expect(describeChange(opened, min)).toBe("Notes minimized");
		const back = reduce(min, { type: "restore", id });
		expect(describeChange(min, back)).toBe("Notes restored");
		const closed = reduce(back, { type: "close", id });
		expect(describeChange(back, closed)).toBe("Notes closed");
	});

	it("says nothing for moves and focus changes", () => {
		const moved = reduce(opened, {
			type: "moveTo",
			id,
			bounds: { x: 10, y: 10, w: 400, h: 300 },
		});
		expect(describeChange(opened, moved)).toBeNull();
		expect(describeChange(opened, opened)).toBeNull();
	});
});

describe("local preferences", () => {
	const store = (value: string | null) => ({ getItem: () => value });

	it("fall back to the defaults for nothing, junk or the wrong shape", () => {
		expect(loadPrefs(store(null))).toEqual(DEFAULT_PREFS);
		expect(loadPrefs(store("{nope"))).toEqual(DEFAULT_PREFS);
		expect(loadPrefs(store("42"))).toEqual(DEFAULT_PREFS);
	});

	it("keep valid sections and replace invalid ones section by section", () => {
		const prefs = loadPrefs(
			store(
				JSON.stringify({
					dock: {
						position: "left",
						size: 500,
						magnification: { enabled: false, size: 100 },
						autoHide: false,
					},
					snapping: { enabled: false, quarters: true, edgeThreshold: 12 },
					animations: "off",
					accent: "not-a-colour",
					unknown: true,
				}),
			),
		);
		// the dock has a bad size, so the whole section is the default
		expect(prefs.dock).toEqual(DEFAULT_PREFS.dock);
		expect(prefs.snapping).toEqual({
			enabled: false,
			quarters: true,
			edgeThreshold: 12,
		});
		expect(prefs.animations).toBe("off");
		expect(prefs.accent).toBe("neo");
		expect(prefs).not.toHaveProperty("unknown");
	});

	it("read what the M2 stub stored (dock, snapping, animations only)", () => {
		const prefs = loadPrefs(
			store(
				JSON.stringify({
					dock: { ...DEFAULT_PREFS.dock, position: "right" },
					snapping: DEFAULT_PREFS.snapping,
					animations: "reduced",
				}),
			),
		);
		expect(prefs.dock.position).toBe("right");
		expect(prefs.animations).toBe("reduced");
		expect(prefs.defaultView).toBe("classic");
	});

	it("round-trip through storage and survive a throwing setItem", () => {
		let saved = "";
		savePrefs(
			{
				setItem: (_key, value) => {
					saved = value;
				},
			},
			DEFAULT_PREFS,
		);
		expect(loadPrefs(store(saved))).toEqual(DEFAULT_PREFS);
		expect(() =>
			savePrefs(
				{
					setItem: () => {
						throw new Error("quota");
					},
				},
				DEFAULT_PREFS,
			),
		).not.toThrow();
	});

	it("the controller persists changes under the prefs key", () => {
		const setItem = vi.fn();
		const controller = createController({ storage: { setItem } });
		controller.setPrefs({
			...DEFAULT_PREFS,
			dock: { ...DEFAULT_PREFS.dock, position: "right" },
		});
		expect(setItem.mock.calls[0]?.[0]).toBe(PREFS_KEY);
		expect(controller.prefs.get().dock.position).toBe("right");
	});
});

describe("lazyApp", () => {
	afterEach(resetLazyApps);

	const app = (load: AppDef["load"]): AppDef => ({
		id: "lazy",
		title: "Lazy",
		icon: "list",
		tone: "blue",
		single: true,
		defaultSize: { w: 100, h: 100 },
		minSize: { w: 100, h: 100 },
		load,
	});

	it("loads the content once per app", async () => {
		const load = vi.fn(async () => ({ default: Hello }));
		const def = app(load);
		expect(lazyApp(def)).toBe(lazyApp(def));
		const Content = lazyApp(def);
		render(
			<Suspense fallback="loading">
				<Content id="w1" app="lazy" href={null} svc={null} />
			</Suspense>,
		);
		expect(await screen.findByText("hello")).toBeTruthy();
		expect(load).toHaveBeenCalledTimes(1);
	});

	it("forgets a failed load so a reload can try again", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const load = vi.fn(async () => {
			throw new Error("chunk gone");
		});
		const def = app(load);
		const First = lazyApp(def);
		render(
			<Catch>
				<Suspense fallback="loading">
					<First id="w1" app="lazy" href={null} svc={null} />
				</Suspense>
			</Catch>,
		);
		expect(await screen.findByText("caught: chunk gone")).toBeTruthy();
		expect(lazyApp(def)).not.toBe(First);
		vi.restoreAllMocks();
	});
});

describe("Clock", () => {
	it("formats weekday, day, month and time", () => {
		const text = formatClock(new Date(2026, 9, 25, 18, 42), "en-GB");
		expect(text).toMatch(/Sun/);
		expect(text).toMatch(/25/);
		expect(text).toMatch(/Oct/);
		expect(text).toMatch(/18:42/);
	});

	it("renders a time element with a machine readable value", () => {
		render(<Clock now={() => new Date(Date.UTC(2026, 9, 25, 18, 42))} />);
		const time = document.querySelector("time");
		expect(time?.getAttribute("datetime")).toBe("2026-10-25T18:42:00.000Z");
	});
});

describe("useChromeState", () => {
	it("does not re-render the chrome when a window only moves", () => {
		const store = createDesktopStore(createInitialState(area));
		store.dispatch({ type: "open", input: input("A") });
		const id = store.getState().focused ?? "";
		renders.count = 0;
		render(<Probe store={store} />);
		const initial = renders.count;
		act(() =>
			store.dispatch({
				type: "moveTo",
				id,
				bounds: { x: 90, y: 90, w: 400, h: 300 },
			}),
		);
		expect(renders.count).toBe(initial);
		act(() => store.dispatch({ type: "open", input: input("B") }));
		expect(renders.count).toBeGreaterThan(initial);
		expect(screen.getByTestId("n").textContent).toBe("2");
	});
});
