import { act, fireEvent, screen, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWindowVisible } from "@/lib/window";
import { DesktopShell } from "./DesktopShell";
import type { WindowContentProps } from "./registry";
import { PLACEHOLDER_APPS } from "./test-apps";
import { renderDesktop, testController } from "./test-utils";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	// jsdom has no `elementFromPoint`: the drag tests give it one.
	Reflect.deleteProperty(document, "elementFromPoint");
});

let mounts = 0;
/** Stands in for a terminal or an upload: it counts on, and says whether its window is on screen. */
function Running({ app }: WindowContentProps) {
	const visible = useWindowVisible();
	const [ticks, setTicks] = useState(0);
	useEffect(() => {
		mounts += 1;
		const timer = setInterval(() => setTicks((n) => n + 1), 100);
		return () => clearInterval(timer);
	}, []);
	return (
		<div>
			<input aria-label={`${app} input`} />
			<output aria-label={`${app} ticks`}>{ticks}</output>
			<span data-testid={`${app}-visible`}>{String(visible)}</span>
		</div>
	);
}

function setup({ desks = 2 } = {}) {
	const controller = testController({ pins: ["notes", "counter", "list"] });
	const view = renderDesktop(
		<DesktopShell
			apps={PLACEHOLDER_APPS}
			controller={controller}
			renderWindow={(props) => <Running {...props} />}
		/>,
		controller,
	);
	const state = () => controller.store.getState();
	const dock = () => within(screen.getByRole("toolbar", { name: "Dock" }));
	fireEvent.click(dock().getByRole("button", { name: "Counter" }));
	fireEvent.click(dock().getByRole("button", { name: "Long list" }));
	for (let i = 1; i < desks; i++)
		act(() => controller.store.dispatch({ type: "addDesk", go: false }));
	const win = (app: string) => {
		const found = Object.values(state().windows).find((w) => w.app === app);
		if (!found) throw new Error(`no window of ${app}`);
		return found;
	};
	const frame = (app: string) => {
		const found = document.querySelector<HTMLElement>(
			`.wm-win[data-app="${app}"]`,
		);
		if (!found) throw new Error(`no frame of ${app}`);
		return found;
	};
	const key = (
		code: string,
		init: KeyboardEventInit = {},
		target: Element = document.body,
	) => {
		const event = new KeyboardEvent("keydown", {
			code,
			key: code,
			altKey: true,
			bubbles: true,
			cancelable: true,
			...init,
		});
		act(() => {
			target.dispatchEvent(event);
		});
		return event;
	};
	const desk = (n: number) =>
		dock().getByRole("button", { name: new RegExp(`^Desktop ${n}:`) });
	const move = (app: string, to: number) =>
		act(() =>
			controller.store.dispatch({
				type: "moveToDesk",
				ids: [win(app).id],
				desk: state().desks[to - 1] as number,
			}),
		);
	return { controller, view, state, dock, win, frame, key, desk, move };
}

describe("switching desktops", () => {
	it("goes left and right with Alt and the arrows, and says where it is", () => {
		const { key, state, controller } = setup();
		expect(key("ArrowRight").defaultPrevented).toBe(true);
		expect(state().desk).toBe(2);
		expect(controller.live.get().text).toBe("Desktop 2 of 2");
		// At the end the key is still neod's (the browser must not go Back), and it says so.
		expect(key("ArrowRight").defaultPrevented).toBe(true);
		expect(controller.live.get().text).toBe("This is the last desktop");
		key("ArrowLeft");
		expect(state().desk).toBe(1);
	});

	it("leaves the keys to the browser with one desktop, and to a text field or a terminal always", () => {
		const single = setup({ desks: 1 });
		expect(single.key("ArrowLeft").defaultPrevented).toBe(false);
		single.view.unmount();

		const { key, state, frame } = setup();
		const field = within(frame("list")).getByRole("textbox");
		expect(key("ArrowRight", {}, field).defaultPrevented).toBe(false);
		const terminal = document.createElement("div");
		terminal.className = "xterm";
		const inner = document.createElement("span");
		terminal.append(inner);
		frame("list").querySelector(".wm-body")?.append(terminal);
		expect(key("ArrowRight", {}, inner).defaultPrevented).toBe(false);
		// AltGr arrives as Ctrl and Alt.
		expect(key("ArrowRight", { ctrlKey: true }).defaultPrevented).toBe(false);
		expect(state().desk).toBe(1);
	});

	it("keeps a window of another desktop running, out of reach and hidden from screen readers", () => {
		vi.useFakeTimers();
		mounts = 0;
		const { frame, desk, move } = setup();
		const made = mounts;
		act(() => vi.advanceTimersByTime(300));
		const ticks = () =>
			Number(
				within(frame("counter")).getByLabelText("counter ticks").textContent,
			);
		const before = ticks();
		move("counter", 2);
		expect(frame("counter").classList).toContain("is-away");
		expect(frame("counter").hasAttribute("inert")).toBe(true);
		// Only a window that is away is translated.
		expect(frame("counter").style.translate).toContain("100vw");
		expect(frame("list").style.translate).toBe("");
		// Pages that pause when hidden pause, as with a minimized window.
		expect(screen.getByTestId("counter-visible").textContent).toBe("false");
		act(() => vi.advanceTimersByTime(500));
		expect(ticks()).toBeGreaterThan(before + 3);
		fireEvent.click(desk(2));
		expect(frame("counter").hasAttribute("inert")).toBe(false);
		expect(screen.getByTestId("counter-visible").textContent).toBe("true");
		expect(mounts).toBe(made);
	});

	it("never leaves the keyboard in a window that left the screen", () => {
		const { frame, key } = setup();
		const body = frame("list").querySelector<HTMLElement>(".wm-body");
		body?.focus();
		expect(frame("list").contains(document.activeElement)).toBe(true);
		key("ArrowRight");
		expect(frame("list").contains(document.activeElement)).toBe(false);
	});
});

describe("windows and the Dock across desktops", () => {
	it("shows the desktop's number on the icon of an app that is elsewhere, and a click goes there", () => {
		const { dock, move, state } = setup();
		move("counter", 2);
		const icon = dock().getByRole("button", {
			name: "Counter, on Desktop 2",
		});
		expect(icon.querySelector(".dk-where")?.textContent).toBe("2");
		expect(icon.querySelector(".dk-run")).toBeNull();
		fireEvent.click(icon);
		expect(state().desk).toBe(2);
		expect(Object.keys(state().windows)).toHaveLength(2);
	});

	it("moves a window by its menu, stays, and offers to go there", async () => {
		const { frame, state, win } = setup();
		fireEvent.pointerDown(
			within(frame("list")).getByRole("button", { name: "Window menu" }),
			{ button: 0 },
		);
		fireEvent.click(
			await screen.findByRole("menuitem", { name: "Move to Desktop 2" }),
		);
		expect([state().desk, win("list").desk]).toEqual([1, 2]);
		fireEvent.click(await screen.findByRole("button", { name: "Go there" }));
		expect(state().desk).toBe(2);
	});

	it("moves all windows of an app by its Dock icon's menu", async () => {
		const { dock, win, state } = setup({ desks: 1 });
		fireEvent.contextMenu(dock().getByRole("button", { name: "Long list" }));
		fireEvent.click(
			await screen.findByRole("menuitem", { name: "Move to a new desktop" }),
		);
		expect([state().desks, win("list").desk, state().desk]).toEqual([
			[1, 2],
			2,
			1,
		]);
	});

	const stubFrames = () =>
		vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
			paint(0);
			return 0;
		});
	const under = (element: () => Element) => {
		document.elementFromPoint = () => element();
	};

	it("takes a window dragged onto a number, and stays", () => {
		stubFrames();
		const { frame, desk, win, state } = setup();
		const before = win("list").bounds;
		const bar = within(frame("list")).getByRole("toolbar");
		fireEvent.pointerDown(bar, {
			button: 0,
			pointerId: 1,
			clientX: 300,
			clientY: 100,
		});
		under(() => desk(2));
		act(() => {
			fireEvent.pointerMove(bar, { pointerId: 1, clientX: 600, clientY: 690 });
		});
		expect(desk(2).classList).toContain("is-drop");
		// The Dock shows itself while something is carried, and nothing snaps under it.
		expect(screen.getByRole("toolbar", { name: "Dock" }).dataset.drag).toBe(
			"true",
		);
		expect(screen.queryByTestId("snap-preview")).toBeNull();
		act(() => {
			fireEvent.pointerUp(bar, { pointerId: 1 });
		});
		expect([state().desk, win("list").desk]).toEqual([1, 2]);
		expect(win("list").bounds).toEqual(before);
		expect(frame("list").style.left).toBe(`${before.x}px`);
	});

	it("switches when a number is held over, so the window can be placed, and Escape takes it back", () => {
		// The fake timers bring their own animation frames: ours go on top.
		vi.useFakeTimers();
		stubFrames();
		const { frame, desk, win, state } = setup();
		const bar = within(frame("list")).getByRole("toolbar");
		const hold = () => {
			fireEvent.pointerDown(bar, {
				button: 0,
				pointerId: 1,
				clientX: 300,
				clientY: 100,
			});
			under(() => desk(2));
			act(() => {
				fireEvent.pointerMove(bar, {
					pointerId: 1,
					clientX: 600,
					clientY: 690,
				});
			});
			act(() => vi.advanceTimersByTime(700));
		};
		hold();
		expect([state().desk, win("list").desk]).toEqual([2, 2]);
		act(() => {
			fireEvent.keyDown(document.body, { key: "Escape" });
		});
		expect([state().desk, win("list").desk]).toEqual([1, 1]);
		hold();
		under(() => screen.getByTestId("window-layer"));
		act(() => {
			fireEvent.pointerMove(bar, { pointerId: 1, clientX: 340, clientY: 160 });
		});
		act(() => {
			fireEvent.pointerUp(bar, { pointerId: 1 });
		});
		expect([state().desk, win("list").desk]).toEqual([2, 2]);
	});

	it("takes an app's windows with its Dock icon; inside the Dock a drag changes nothing", () => {
		const { dock, desk, win, state } = setup();
		const icon = () => dock().getByRole("button", { name: /^Long list/ });
		const drag = (to: () => Element) => {
			const button = icon();
			fireEvent.pointerDown(button, {
				button: 0,
				pointerId: 1,
				clientX: 500,
				clientY: 680,
			});
			under(to);
			act(() => {
				fireEvent.pointerMove(button, {
					pointerId: 1,
					clientX: 560,
					clientY: 680,
				});
			});
			act(() => {
				fireEvent.pointerUp(button, { pointerId: 1 });
			});
			fireEvent.click(button);
		};
		drag(() => screen.getByRole("toolbar", { name: "Dock" }));
		// Neither moved nor minimized by the click that ends the drag.
		expect([win("list").desk, win("list").state]).toEqual([1, "normal"]);
		drag(() => desk(2));
		expect([win("list").desk, win("counter").desk, state().desk]).toEqual([
			2, 1, 1,
		]);
		// The next plain click works again.
		fireEvent.click(icon());
		expect(state().desk).toBe(2);
	});
});

describe("all desktops", () => {
	const overview = () => screen.queryByRole("dialog", { name: "All desktops" });

	it("opens with Alt and Up, closes with Alt and Down and Escape, and gives the focus back", async () => {
		const { key, frame } = setup();
		const body = frame("list").querySelector<HTMLElement>(".wm-body");
		body?.focus();
		key("ArrowUp");
		expect(overview()).not.toBeNull();
		expect(screen.getByTestId("window-layer").hasAttribute("inert")).toBe(true);
		key("ArrowDown", {}, document.activeElement ?? document.body);
		expect(overview()).toBeNull();
		await act(async () => {});
		expect(document.activeElement).toBe(body);
		// Closed, the key does nothing and stays with the browser.
		expect(key("ArrowDown").defaultPrevented).toBe(false);
		key("ArrowUp");
		fireEvent.keyDown(document.activeElement ?? document.body, {
			key: "Escape",
		});
		expect(overview()).toBeNull();
	});

	it("moves a window by its number, adds and closes desktops", () => {
		const { key, state, win, controller } = setup();
		key("ArrowUp");
		const open = within(overview() as HTMLElement);
		const mini = open.getByRole("button", { name: /^Long list, Desktop 1\./ });
		expect(document.activeElement).toBe(mini);
		fireEvent.keyDown(mini, { key: "2" });
		expect(win("list").desk).toBe(2);
		expect(document.activeElement?.getAttribute("data-win")).toBe(
			win("list").id,
		);
		fireEvent.click(open.getByRole("button", { name: "New desktop" }));
		expect(state().desks).toHaveLength(3);
		expect(state().desk).toBe(1);
		fireEvent.click(open.getByRole("button", { name: /^Close Desktop 2;/ }));
		expect(state().desks).toHaveLength(2);
		expect(win("list").desk).toBe(1);
		expect(controller.live.get().text).not.toBe("");
		expect(
			screen.getByText("Desktop closed. 1 window moved to Desktop 1."),
		).toBeTruthy();
		// The Delete key on a card closes its desktop.
		fireEvent.keyDown(open.getByRole("button", { name: "Desktop 2" }), {
			key: "Delete",
		});
		expect(state().desks).toEqual([1]);
	});

	it("takes a window dragged onto another desktop or onto New desktop", () => {
		const { key, win, state } = setup();
		key("ArrowUp");
		const open = within(overview() as HTMLElement);
		const drag = (to: Element) => {
			const mini = open.getByRole("button", { name: /^Long list,/ });
			document.elementFromPoint = () => to;
			fireEvent.pointerDown(mini, {
				button: 0,
				pointerId: 1,
				clientX: 10,
				clientY: 10,
			});
			act(() => {
				fireEvent.pointerMove(mini, {
					pointerId: 1,
					clientX: 300,
					clientY: 200,
				});
			});
			act(() => {
				fireEvent.pointerUp(mini, { pointerId: 1 });
			});
			fireEvent.click(mini);
		};
		drag(open.getByRole("button", { name: "Desktop 2" }));
		expect(win("list").desk).toBe(2);
		// The miniature was made anew; it has the focus, so the keys go on working.
		expect(document.activeElement?.getAttribute("data-win")).toBe(
			win("list").id,
		);
		expect(overview()).not.toBeNull();
		drag(open.getByRole("button", { name: "New desktop" }));
		expect([state().desks.length, win("list").desk]).toEqual([3, 3]);
	});

	it("opens a window or a desktop chosen in it", () => {
		const { key, state, move } = setup();
		move("counter", 2);
		key("ArrowUp");
		fireEvent.click(
			within(overview() as HTMLElement).getByRole("button", {
				name: /^Counter, Desktop 2\./,
			}),
		);
		expect(overview()).toBeNull();
		expect(state().desk).toBe(2);
	});
});

describe("the keyboard after a switch", () => {
	/** A click as the browsers make it: the button has the focus; `detail` 0 is Enter or Space. */
	const click = (button: HTMLElement, detail: number) => {
		act(() => button.focus());
		fireEvent.click(button, { detail });
	};

	it("goes with a mouse click to the window that looks focused, to its terminal if it has one", async () => {
		const { desk, dock, move, frame } = setup();
		move("counter", 2);
		const terminal = document.createElement("textarea");
		terminal.className = "xterm-helper-textarea";
		frame("counter").querySelector(".wm-body")?.append(terminal);
		click(desk(2), 1);
		expect(document.activeElement).toBe(terminal);
		click(desk(1), 1);
		expect(frame("list").contains(document.activeElement)).toBe(true);
		// The overview opened and left with the mouse gives it back to the window too.
		click(dock().getByRole("button", { name: "All desktops" }), 1);
		fireEvent.click(screen.getByRole("button", { name: "Done" }));
		await act(async () => {});
		expect(frame("list").contains(document.activeElement)).toBe(true);
	});

	it("stays on the switcher for someone who uses the keys, and no letter acts from there", () => {
		const { desk, move } = setup();
		move("counter", 2);
		click(desk(2), 0);
		expect(document.activeElement).toBe(desk(2));
		expect(fireEvent.keyDown(desk(2), { key: "/", code: "Slash" })).toBe(true);
		fireEvent.keyDown(desk(2), { key: "g", code: "KeyG" });
		expect(fireEvent.keyDown(desk(2), { key: "n", code: "KeyN" })).toBe(true);
	});
});

describe("desktop keys while the desktop must not change", () => {
	afterEach(() => Reflect.deleteProperty(document, "fullscreenElement"));

	it("are taken and do nothing while something is carried, and in full screen", () => {
		const { key, state, controller } = setup();
		const held = () => {
			expect(key("ArrowRight").defaultPrevented).toBe(true);
			key("ArrowUp");
			expect(screen.queryByRole("dialog", { name: "All desktops" })).toBeNull();
			expect(state().desk).toBe(1);
		};
		act(() => controller.drag.set({ dragging: true, snap: null }));
		held();
		act(() => controller.drag.set({ dragging: false, snap: null }));
		Object.defineProperty(document, "fullscreenElement", {
			configurable: true,
			value: document.body,
		});
		held();
		Reflect.deleteProperty(document, "fullscreenElement");
		key("ArrowRight");
		expect(state().desk).toBe(2);
	});

	it("do not send the browser Back during a drag with one desktop either", () => {
		const { key, controller } = setup({ desks: 1 });
		act(() => controller.drag.set({ dragging: true, snap: null }));
		expect(key("ArrowLeft").defaultPrevented).toBe(true);
	});
});

describe("Escape in all desktops", () => {
	it("goes back after a click beside the buttons, and the windows behind do not hear it", () => {
		const { key } = setup();
		key("ArrowUp");
		// The focus does not leave on a press beside the buttons.
		expect(
			fireEvent.mouseDown(
				screen.getByRole("heading", { name: "All desktops" }),
			),
		).toBe(false);
		const behind = vi.fn();
		document.addEventListener("keydown", behind, true);
		act(() => (document.activeElement as HTMLElement).blur());
		fireEvent.keyDown(document.body, { key: "Escape" });
		document.removeEventListener("keydown", behind, true);
		expect(screen.queryByRole("dialog", { name: "All desktops" })).toBeNull();
		expect(behind).not.toHaveBeenCalled();
	});
});
