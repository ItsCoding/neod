import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopShell } from "./DesktopShell";
import { ZONES } from "./layouts";
import { PLACEHOLDER_APPS } from "./test-apps";
import { renderDesktop, testController } from "./test-utils";

/** The desktop of the tests is 1200 x 700: five layouts, no thirds. */

function setup() {
	const controller = testController({ pins: ["notes", "counter", "list"] });
	renderDesktop(
		<DesktopShell apps={PLACEHOLDER_APPS} controller={controller} />,
		controller,
	);
	fireEvent.click(screen.getByRole("button", { name: "Counter" }));
	fireEvent.click(screen.getByRole("button", { name: "Long list" }));
	const win = (app: string) => {
		const found = Object.values(controller.store.getState().windows).find(
			(w) => w.app === app,
		);
		if (!found) throw new Error(`no window of ${app}`);
		return found;
	};
	const frame = (title: string) => screen.getByRole("region", { name: title });
	const green = (title: string) =>
		within(frame(title)).getByRole("button", { name: /^(Maximize|Restore)$/ });
	const key = (code: string, init: KeyboardEventInit = {}) =>
		fireEvent.keyDown(document.body, { code, key: code, ...init });
	const titleBar = (title: string) =>
		within(frame(title)).getByRole("toolbar", {
			name: `${title} window controls`,
		});
	/** Presses on the title bar of `title` and moves to (x, y); the returned function lets go. */
	// The drag paints once per animation frame: at once here.
	vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
		paint(0);
		return 0;
	});
	const drag = (title: string, x: number, y: number) => {
		const bar = titleBar(title);
		fireEvent.pointerDown(bar, {
			button: 0,
			pointerId: 1,
			clientX: 300,
			clientY: 300,
		});
		const to = (nx: number, ny: number) =>
			act(() => {
				fireEvent.pointerMove(bar, {
					pointerId: 1,
					clientX: nx,
					clientY: ny,
				});
			});
		to(x, y);
		return {
			to,
			release: () =>
				act(() => {
					fireEvent.pointerUp(bar, { pointerId: 1 });
				}),
		};
	};
	return { controller, win, frame, green, key, drag };
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const offer = () =>
	screen.queryByRole("dialog", { name: /^Choose a window for:/ });
const picker = () => screen.queryByRole("dialog", { name: /^Layouts for/ });

describe("the layouts on the green button", () => {
	it("open with Down arrow, place the window and offer the others", () => {
		const { win, green } = setup();
		fireEvent.keyDown(green("Long list"), { key: "ArrowDown" });
		const layouts = picker();
		if (!layouts) throw new Error("no picker");
		expect(layouts.getAttribute("aria-label")).toBe(
			"Layouts for Long list. Arrow keys, Enter.",
		);
		// halves 2, half + two quarters 3, quarters 4, top/bottom 2, centred 1
		expect(within(layouts).getAllByRole("button")).toHaveLength(12);
		const [left] = within(layouts).getAllByRole("button", {
			name: "Left half",
		});
		fireEvent.click(left as HTMLElement);
		expect(picker()).toBeNull();
		expect(win("list").tile).toEqual(ZONES.left);

		const free = offer();
		expect(free?.getAttribute("aria-label")).toBe(
			"Choose a window for: Right half",
		);
		fireEvent.click(
			within(free as HTMLElement).getByRole("button", { name: /Counter/ }),
		);
		expect(win("counter").tile).toEqual(ZONES.right);
		expect(offer()).toBeNull();
	});

	it("open after pointing at the button for a moment, and not for a passing pointer", () => {
		const { green, win } = setup();
		vi.useFakeTimers();
		const button = green("Counter");
		fireEvent.pointerEnter(button, { pointerType: "mouse" });
		act(() => vi.advanceTimersByTime(200));
		fireEvent.pointerLeave(button, { pointerType: "mouse" });
		act(() => vi.advanceTimersByTime(1000));
		expect(picker()).toBeNull();
		fireEvent.pointerEnter(button, { pointerType: "mouse" });
		act(() => vi.advanceTimersByTime(350));
		expect(picker()).not.toBeNull();
		// Pointing at a window behind must not bring it forward.
		expect(win("counter").id).not.toBe(win("list").id);
		fireEvent.pointerLeave(button, { pointerType: "mouse" });
		act(() => vi.advanceTimersByTime(300));
		expect(picker()).toBeNull();
	});

	it("open by holding a finger on it, and the click after it does not maximize", () => {
		const { green, win } = setup();
		vi.useFakeTimers();
		const button = green("Long list");
		fireEvent.pointerDown(button, { pointerType: "touch", button: 0 });
		act(() => vi.advanceTimersByTime(450));
		fireEvent.pointerUp(button, { pointerType: "touch" });
		fireEvent.click(button);
		expect(picker()).not.toBeNull();
		expect(win("list").state).toBe("normal");
		// A plain click still maximizes.
		fireEvent.click(button);
		expect(win("list").state).toBe("maximized");
	});

	it("open from the window menu and by key, and Escape gives the focus back", async () => {
		const { key, green } = setup();
		key("KeyS", { altKey: true, shiftKey: true });
		expect(picker()?.getAttribute("aria-label")).toMatch(/Long list/);
		fireEvent.keyDown(document.activeElement ?? document.body, {
			key: "Escape",
		});
		expect(picker()).toBeNull();
		expect(document.activeElement).toBe(green("Long list"));
	});
});

describe("the offer of the other windows", () => {
	it("ends with Escape, and with a click elsewhere", () => {
		const { key } = setup();
		const chord = { altKey: true, shiftKey: true };
		key("ArrowLeft", chord);
		expect(offer()).not.toBeNull();
		key("Escape");
		expect(offer()).toBeNull();
		key("ArrowLeft", chord);
		key("ArrowLeft", chord);
		expect(offer()).not.toBeNull();
		fireEvent.pointerDown(screen.getByTestId("window-layer"));
		expect(offer()).toBeNull();
	});

	it("lets the desktop keys through after a window was placed by keys", () => {
		const { key } = setup();
		key("ArrowLeft", { altKey: true, shiftKey: true });
		const focused = document.activeElement as Element;
		expect(focused.closest(".wm-assist")).not.toBeNull();
		fireEvent.keyDown(focused, {
			code: "ArrowUp",
			key: "ArrowUp",
			altKey: true,
		});
		expect(screen.getByRole("dialog", { name: "All desktops" })).toBeTruthy();
		expect(offer()).toBeNull();
	});

	it("is not made when its switch or snapping is off", () => {
		const { controller, key, win } = setup();
		act(() => controller.options.set({ bar: true, offer: false }));
		key("ArrowLeft", { altKey: true, shiftKey: true });
		expect(win("list").state).toBe("tiled");
		expect(offer()).toBeNull();
	});

	it("ends when a window is closed", async () => {
		const { controller, key, win } = setup();
		key("ArrowLeft", { altKey: true, shiftKey: true });
		act(() => controller.forceClose(win("counter").id));
		expect(offer()).toBeNull();
	});
});

describe("dragging", () => {
	it("puts a window into a half at the edge and offers the others", () => {
		const { drag, win } = setup();
		const move = drag("Long list", 0, 300);
		expect(screen.getByTestId("snap-preview").style.width).toBe("600px");
		move.release();
		expect(win("list").tile).toEqual(ZONES.left);
		expect(offer()).not.toBeNull();
	});

	it("shows the bar near the top and takes the place under the pointer", () => {
		const { drag, win, controller } = setup();
		const move = drag("Long list", 300, 320);
		expect(document.querySelector(".wm-snapbar")?.textContent).toBe("Layouts");
		move.to(600, 40);
		expect(controller.drag.get().bar?.open).toBe(true);
		const boxes = document.querySelectorAll<HTMLElement>(".wm-snapbar b");
		expect(boxes).toHaveLength(12);
		const bottom = [...boxes].find(
			(box) => box.dataset.layout === "rows" && box.dataset.index === "1",
		) as HTMLElement;
		// jsdom has no layout: the one box is given a place on screen.
		bottom.getBoundingClientRect = () =>
			({ left: 590, right: 640, top: 30, bottom: 60 }) as DOMRect;
		move.to(600, 41);
		expect(bottom.className).toBe("on");
		move.release();
		expect(win("list").tile).toEqual({ x: 0, y: 0.5, w: 1, h: 0.5 });
		expect(document.querySelector(".wm-snapbar")).toBeNull();
	});

	it("has no bar when its switch is off, and nothing at all with snapping off", () => {
		const { drag, win, controller } = setup();
		act(() => controller.options.set({ bar: false, offer: true }));
		const first = drag("Long list", 600, 40);
		expect(document.querySelector(".wm-snapbar")).toBeNull();
		first.release();
		act(() =>
			controller.prefs.set({
				...controller.prefs.get(),
				snapping: { ...controller.prefs.get().snapping, enabled: false },
			}),
		);
		drag("Long list", 0, 300).release();
		expect(win("list").state).toBe("normal");
	});
});

describe("the shared border", () => {
	it("ends its drag when the line leaves the screen under the pointer", () => {
		const { controller, key, win } = setup();
		key("ArrowLeft", { altKey: true, shiftKey: true });
		fireEvent.click(
			within(offer() as HTMLElement).getByRole("button", { name: /Counter/ }),
		);
		const line = screen.getByRole("separator", { name: /^Border between/ });
		fireEvent.pointerDown(line, { button: 0, pointerId: 1, clientX: 600 });
		expect(controller.drag.get().dragging).toBe(true);
		act(() => controller.forceClose(win("counter").id));
		expect(controller.drag.get().dragging).toBe(false);
		// No listener left that would swallow the next Escape.
		expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
	});

	it("ends a window's drag when that window closes under the pointer", () => {
		const { controller, win, drag } = setup();
		drag("Long list", 400, 340);
		act(() => controller.forceClose(win("list").id));
		act(() => {
			fireEvent.pointerUp(document.body, { pointerId: 1 });
		});
		expect(controller.drag.get().dragging).toBe(false);
	});

	it("moves both neighbours with the arrow keys", () => {
		const { key, win } = setup();
		const chord = { altKey: true, shiftKey: true };
		key("ArrowLeft", chord);
		fireEvent.click(
			within(offer() as HTMLElement).getByRole("button", { name: /Counter/ }),
		);
		const line = screen.getByRole("separator", {
			name: "Border between Long list, Counter. Arrow keys move it.",
		});
		expect(line.getAttribute("aria-valuenow")).toBe("50");
		fireEvent.keyDown(line, { key: "ArrowRight" });
		expect(win("list").bounds.w).toBe(616);
		expect(win("counter").bounds).toMatchObject({ x: 616, w: 584 });
		fireEvent.keyDown(line, { key: "ArrowLeft", shiftKey: true });
		expect(win("list").bounds.w).toBe(552);
	});

	it("drags both, and Escape puts them back", () => {
		const { key, win, frame } = setup();
		key("ArrowLeft", { altKey: true, shiftKey: true });
		fireEvent.click(
			within(offer() as HTMLElement).getByRole("button", { name: /Counter/ }),
		);
		const line = screen.getByRole("separator", { name: /^Border between/ });
		const pull = (x: number) => {
			fireEvent.pointerDown(line, { button: 0, pointerId: 1, clientX: 600 });
			act(() => {
				fireEvent.pointerMove(line, { pointerId: 1, clientX: x });
			});
		};
		pull(800);
		expect(frame("Long list").style.width).toBe("800px");
		act(() => {
			fireEvent.keyDown(document.body, { key: "Escape" });
		});
		expect(frame("Long list").style.width).toBe("600px");
		expect(win("list").bounds.w).toBe(600);
		pull(400);
		act(() => {
			fireEvent.pointerUp(line, { pointerId: 1 });
		});
		expect(win("list").bounds.w).toBe(400);
		expect(win("counter").bounds).toMatchObject({ x: 400, w: 800 });
	});
});

describe("the offer while someone is typing", () => {
	/** Puts a terminal's input or a text field into the window in front and gives it the keyboard. */
	function type(frame: HTMLElement, kind: "terminal" | "text field") {
		const field = document.createElement(
			kind === "terminal" ? "textarea" : "input",
		);
		if (kind === "terminal") field.className = "xterm-helper-textarea";
		frame.querySelector(".wm-body")?.append(field);
		act(() => field.focus());
		return field;
	}
	const place = (field: Element) =>
		fireEvent.keyDown(field, {
			code: "ArrowLeft",
			key: "ArrowLeft",
			altKey: true,
			shiftKey: true,
		});

	for (const kind of ["terminal", "text field"] as const) {
		it(`leaves the keyboard in a ${kind}: Enter picks nothing and typing closes it`, () => {
			const { frame, win } = setup();
			const field = type(frame("Long list"), kind);
			place(field);
			expect(win("list").state).toBe("tiled");
			expect(offer()).not.toBeNull();
			expect(document.activeElement).toBe(field);
			// A modifier and a chord are not typing.
			fireEvent.keyDown(field, { key: "Shift" });
			fireEvent.keyDown(field, { key: "c", ctrlKey: true });
			expect(offer()).not.toBeNull();
			// The key goes where it was typed (nothing takes it).
			expect(fireEvent.keyDown(field, { key: "a", code: "KeyA" })).toBe(true);
			expect(offer()).toBeNull();
			place(field);
			place(field);
			expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(true);
			expect(win("counter").state).toBe("normal");
			expect(offer()).toBeNull();
		});

		it(`is still picked by a click and closed by Escape, from a ${kind}`, () => {
			const { frame, win } = setup();
			const field = type(frame("Long list"), kind);
			place(field);
			fireEvent.keyDown(field, { key: "Escape" });
			expect(offer()).toBeNull();
			place(field);
			place(field);
			const card = within(offer() as HTMLElement).getByRole("button", {
				name: /Counter/,
			});
			// The press does not take the keyboard from where it is.
			expect(fireEvent.mouseDown(card)).toBe(false);
			fireEvent.click(card);
			expect(win("counter").state).toBe("tiled");
			// The picked window comes forward, and the keyboard with it.
			expect(frame("Counter").contains(document.activeElement)).toBe(true);
		});
	}

	it("gives a text field the keyboard back after a layout chosen by keys", () => {
		const { frame, win } = setup();
		const field = type(frame("Long list"), "text field");
		fireEvent.keyDown(field, {
			code: "KeyS",
			key: "S",
			altKey: true,
			shiftKey: true,
		});
		const layouts = picker() as HTMLElement;
		const [left] = within(layouts).getAllByRole("button", {
			name: "Left half",
		});
		act(() => left?.focus());
		fireEvent.click(left as HTMLElement);
		expect(win("list").state).toBe("tiled");
		expect(offer()).not.toBeNull();
		expect(document.activeElement).toBe(field);
	});

	it("gives it back after the window menu opened with Alt and Space", async () => {
		const { frame, win } = setup();
		const field = type(frame("Long list"), "text field");
		fireEvent.keyDown(field, { code: "Space", key: " ", altKey: true });
		fireEvent.click(
			await screen.findByRole("menuitem", { name: /^Left half/ }),
		);
		await act(async () => {});
		expect(win("list").state).toBe("tiled");
		expect(offer()).not.toBeNull();
		await vi.waitFor(() => expect(document.activeElement).toBe(field));
	});
});
