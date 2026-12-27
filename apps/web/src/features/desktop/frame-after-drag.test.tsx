import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopShell } from "./DesktopShell";
import { ZONES } from "./layouts";
import { PLACEHOLDER_APPS } from "./test-apps";
import { renderDesktop, testController } from "./test-utils";

// A drag writes the frame's style itself, and React only writes the values that differ from its last render. So after
// every way a drag can end, all four values have to be the store's. The desktop of the tests is 1200 x 700.

afterEach(() => {
	vi.unstubAllGlobals();
	// jsdom has no `elementFromPoint`: the test of the desktop numbers gives it one.
	Reflect.deleteProperty(document, "elementFromPoint");
});

function setup() {
	// The drag paints once per animation frame: at once here.
	vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
		paint(0);
		return 0;
	});
	const controller = testController({ pins: ["counter"] });
	renderDesktop(
		<DesktopShell apps={PLACEHOLDER_APPS} controller={controller} />,
		controller,
	);
	fireEvent.click(screen.getByRole("button", { name: "Counter" }));
	const win = () => {
		const found = Object.values(controller.store.getState().windows)[0];
		if (!found) throw new Error("no window");
		return found;
	};
	const frame = () => screen.getByRole("region", { name: "Counter" });
	/** The frame's box as its style has it. */
	const shown = () => {
		const { left, top, width, height } = frame().style;
		return {
			x: Number.parseFloat(left),
			y: Number.parseFloat(top),
			w: Number.parseFloat(width),
			h: Number.parseFloat(height),
		};
	};
	/** Presses on `handle` and moves to (x, y). */
	const press = (handle: Element, x: number, y: number) => {
		fireEvent.pointerDown(handle, {
			button: 0,
			pointerId: 1,
			clientX: 300,
			clientY: 300,
		});
		act(() => {
			fireEvent.pointerMove(handle, { pointerId: 1, clientX: x, clientY: y });
		});
		const release = () =>
			act(() => {
				fireEvent.pointerUp(handle, { pointerId: 1 });
			});
		const giveUp = () =>
			act(() => {
				fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
			});
		return { release, giveUp };
	};
	const titleBar = () => within(frame()).getByRole("toolbar");
	const move = (x: number, y: number) => press(titleBar(), x, y);
	const resize = (edge: string, x: number, y: number) => {
		const handle = frame().querySelector(`.wm-rz-${edge}`);
		if (!handle) throw new Error("no handle");
		return press(handle, x, y);
	};
	/** Drags the title bar to (x, y) and lets go there. */
	const drop = (x: number, y: number) => move(x, y).release();
	return { controller, win, shown, move, drop, resize };
}

const LEFT = { x: 0, y: 0, w: 600, h: 700 };
const RIGHT = { x: 600, y: 0, w: 600, h: 700 };

describe("the frame after a drag", () => {
	it("is in the new place after a half was dragged to the other half", () => {
		const { win, shown, drop } = setup();
		drop(0, 350);
		expect(shown()).toEqual(LEFT);
		drop(1199, 350);
		expect(win().bounds).toEqual(RIGHT);
		expect(shown()).toEqual(RIGHT);
	});

	it("is in the corner after a half was dragged into it", () => {
		const { win, shown, drop } = setup();
		drop(0, 350);
		drop(1199, 699);
		const corner = { x: 600, y: 350, w: 600, h: 350 };
		expect(win().bounds).toEqual(corner);
		expect(shown()).toEqual(corner);
	});

	it("is back in its place after a drag into the same place", () => {
		const { win, shown, drop } = setup();
		drop(0, 350);
		drop(0, 360);
		expect(win().bounds).toEqual(LEFT);
		expect(shown()).toEqual(LEFT);
	});

	it("fills the desktop again after a maximized window was dragged to the top", () => {
		const { win, shown, drop } = setup();
		const full = { x: 0, y: 0, w: 1200, h: 700 };
		drop(600, 0);
		expect(shown()).toEqual(full);
		drop(600, 0);
		expect(win().state).toBe("maximized");
		expect(shown()).toEqual(full);
	});

	it("is back after Escape", () => {
		const { win, shown, drop, move } = setup();
		drop(0, 350);
		move(900, 500).giveUp();
		expect(win().bounds).toEqual(LEFT);
		expect(shown()).toEqual(LEFT);
	});

	it("is where it was after a drop onto a desktop's number", () => {
		const { controller, win, shown, move } = setup();
		act(() => {
			controller.store.dispatch({ type: "addDesk", go: false });
		});
		const before = win().bounds;
		const number = document.querySelector('[data-desk-drop="2"]');
		if (!number) throw new Error("no number");
		document.elementFromPoint = () => number;
		move(600, 690).release();
		expect(win().desk).toBe(2);
		expect(win().bounds).toEqual(before);
		expect(shown()).toEqual(before);
	});

	it("is where it was dropped after a plain move", () => {
		const { win, shown, drop } = setup();
		const before = win().bounds;
		drop(340, 330);
		expect(win().bounds).toEqual({
			...before,
			x: before.x + 40,
			y: before.y + 30,
		});
		expect(shown()).toEqual(win().bounds);
	});

	it("has the new size after a resize", () => {
		const { win, shown, drop, resize } = setup();
		drop(0, 350);
		resize("e", 360, 300).release();
		expect(win().bounds).toEqual({ ...LEFT, w: 660 });
		expect(shown()).toEqual(win().bounds);
	});

	it("has its old size after a resize given up with Escape", () => {
		const { win, shown, drop, resize } = setup();
		drop(0, 350);
		resize("e", 360, 300).giveUp();
		expect(win().bounds).toEqual(LEFT);
		expect(shown()).toEqual(LEFT);
	});
});

describe("the frames after a drag of the shared border", () => {
	/** Two windows side by side, and the border between them held and pulled to x = 800. */
	function pulled() {
		const controller = testController({ pins: ["counter", "list"] });
		renderDesktop(
			<DesktopShell apps={PLACEHOLDER_APPS} controller={controller} />,
			controller,
		);
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		fireEvent.click(screen.getByRole("button", { name: "Long list" }));
		const [first, second] = Object.keys(controller.store.getState().windows);
		if (!first || !second) throw new Error("two windows expected");
		act(() => {
			controller.store.dispatch({ type: "snap", id: first, place: ZONES.left });
			controller.store.dispatch({
				type: "snap",
				id: second,
				place: ZONES.right,
			});
		});
		const line = screen.getByRole("separator", { name: /^Border between/ });
		fireEvent.pointerDown(line, { button: 0, pointerId: 1, clientX: 600 });
		act(() => {
			fireEvent.pointerMove(line, { pointerId: 1, clientX: 800 });
		});
		/** Every frame's box, as its style has it and as the store says it. */
		const boxes = () =>
			[first, second].map((id) => {
				const frame = document.querySelector<HTMLElement>(
					`[data-wm-id="${id}"]`,
				);
				const bounds = controller.store.getState().windows[id]?.bounds;
				return {
					shown: [
						frame?.style.left,
						frame?.style.top,
						frame?.style.width,
						frame?.style.height,
					],
					stored: bounds && [
						`${bounds.x}px`,
						`${bounds.y}px`,
						`${bounds.w}px`,
						`${bounds.h}px`,
					],
				};
			});
		return { controller, line, boxes, second };
	}

	it("are where the desktop says when a neighbour was maximized under the pointer", () => {
		const { controller, boxes, second } = pulled();
		act(() => {
			controller.store.dispatch({ type: "toggleMaximize", id: second });
		});
		expect(controller.drag.get().dragging).toBe(false);
		for (const { shown, stored } of boxes()) expect(shown).toEqual(stored);
	});

	it("are where the desktop says when the desktop changed its size during the drag", () => {
		const { controller, line, boxes } = pulled();
		act(() => {
			controller.store.dispatch({
				type: "viewport",
				area: { x: 0, y: 0, w: 1200, h: 500 },
			});
		});
		act(() => {
			fireEvent.pointerMove(line, { pointerId: 1, clientX: 820 });
			fireEvent.pointerUp(line, { pointerId: 1 });
		});
		for (const { shown, stored } of boxes()) expect(shown).toEqual(stored);
	});
});
