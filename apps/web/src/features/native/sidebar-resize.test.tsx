import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { mockResizeObserver } from "@/test/resize";
import { AppFrame } from "./AppFrame";
import type { AppHost } from "./app-host";
import {
	clampSidebar,
	SIDEBAR_DEFAULT,
	SIDEBAR_MIN,
	sidebarBounds,
} from "./sidebar-resize";

describe("the bounds of a sidebar", () => {
	it("is at least 180 px and at most 60 % of the frame, leaving the main part 320 px", () => {
		expect(sidebarBounds(1000)).toEqual({ min: SIDEBAR_MIN, max: 600 });
		// 60 % of 700 is 420, but only 380 leave 320 px for the main part
		expect(sidebarBounds(700)).toEqual({ min: SIDEBAR_MIN, max: 380 });
	});
	it("never has a maximum below the minimum, and has a fallback while the frame is not measured", () => {
		expect(sidebarBounds(400).max).toBe(SIDEBAR_MIN);
		expect(sidebarBounds(null).max).toBeGreaterThan(SIDEBAR_DEFAULT);
	});
	it("clamps a width into the bounds", () => {
		expect(clampSidebar(50, 1000)).toBe(180);
		expect(clampSidebar(900, 1000)).toBe(600);
		expect(clampSidebar(300, 1000)).toBe(300);
	});
});

const host: Omit<AppHost, "wide"> = {
	kind: "window",
	app: "files",
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
};
const KEY = "neo.sidebar-width.files";

const frame = (resizable = true) => (
	<AppFrame
		app="files"
		host={host}
		sidebar={<p>places</p>}
		sidebarId="side"
		sidebarResize={resizable ? { storageKey: KEY } : undefined}
	>
		<p>main</p>
	</AppFrame>
);
const side = () => document.getElementById("side") as HTMLElement;
const handle = () => screen.getByRole("separator");

let observer: ReturnType<typeof mockResizeObserver>;
beforeEach(() => {
	localStorage.clear();
	mockViewport(true);
	observer = mockResizeObserver(1000);
});
afterEach(() => observer.restore());

describe("a resizable sidebar", () => {
	it("starts at the default width and describes itself as a vertical separator", () => {
		render(frame());
		expect(side().style.width).toBe(`${SIDEBAR_DEFAULT}px`);
		const h = handle();
		expect(h.getAttribute("aria-orientation")).toBe("vertical");
		expect(h.getAttribute("aria-valuenow")).toBe(String(SIDEBAR_DEFAULT));
		expect(h.getAttribute("aria-valuemin")).toBe("180");
		expect(h.getAttribute("aria-valuemax")).toBe("600");
		expect(h.getAttribute("aria-controls")).toBe("side");
		expect(h.tabIndex).toBe(0);
	});

	it("is not resizable unless the app asks for it", () => {
		render(frame(false));
		expect(screen.queryByRole("separator")).toBeNull();
		expect(side().style.width).toBe("");
	});

	it("follows a drag, inside the bounds, and remembers it when the pointer lets go", () => {
		render(frame());
		fireEvent.pointerDown(handle(), { clientX: 232, pointerId: 1 });
		fireEvent.pointerMove(handle(), { clientX: 332, pointerId: 1 });
		expect(side().style.width).toBe("332px");
		fireEvent.pointerMove(handle(), { clientX: 5000, pointerId: 1 });
		expect(side().style.width).toBe("600px");
		fireEvent.pointerMove(handle(), { clientX: -400, pointerId: 1 });
		expect(side().style.width).toBe("180px");
		fireEvent.pointerMove(handle(), { clientX: 282, pointerId: 1 });
		fireEvent.pointerUp(handle(), { clientX: 282, pointerId: 1 });
		expect(side().style.width).toBe("282px");
		expect(localStorage.getItem(KEY)).toBe("282");
	});

	it("changes by 16 px with the arrow keys and goes to the ends with Home and End", () => {
		render(frame());
		fireEvent.keyDown(handle(), { key: "ArrowRight" });
		expect(side().style.width).toBe(`${SIDEBAR_DEFAULT + 16}px`);
		fireEvent.keyDown(handle(), { key: "ArrowLeft" });
		fireEvent.keyDown(handle(), { key: "ArrowLeft" });
		expect(side().style.width).toBe(`${SIDEBAR_DEFAULT - 16}px`);
		expect(handle().getAttribute("aria-valuenow")).toBe(
			String(SIDEBAR_DEFAULT - 16),
		);
		fireEvent.keyDown(handle(), { key: "End" });
		expect(side().style.width).toBe("600px");
		fireEvent.keyDown(handle(), { key: "ArrowRight" });
		expect(side().style.width).toBe("600px");
		fireEvent.keyDown(handle(), { key: "Home" });
		expect(side().style.width).toBe("180px");
		expect(localStorage.getItem(KEY)).toBe("180");
	});

	it("goes back to the default on a double click and forgets the stored width", () => {
		localStorage.setItem(KEY, "400");
		render(frame());
		expect(side().style.width).toBe("400px");
		fireEvent.doubleClick(handle());
		expect(side().style.width).toBe(`${SIDEBAR_DEFAULT}px`);
		expect(localStorage.getItem(KEY)).toBeNull();
	});

	it("is remembered: a new frame starts at the stored width", () => {
		const first = render(frame());
		fireEvent.keyDown(handle(), { key: "ArrowRight" });
		first.unmount();
		render(frame());
		expect(side().style.width).toBe(`${SIDEBAR_DEFAULT + 16}px`);
	});

	it("is the same in every window: a change in one is seen by the other", () => {
		render(
			<>
				<div id="a">{frame()}</div>
			</>,
		);
		render(<div id="b">{frame()}</div>);
		const [first, second] = screen.getAllByRole("separator");
		if (!first || !second) throw new Error("two handles expected");
		fireEvent.keyDown(first, { key: "ArrowRight" });
		const widths = document.querySelectorAll<HTMLElement>(".nx-side");
		expect([...widths].map((e) => e.style.width)).toEqual([
			`${SIDEBAR_DEFAULT + 16}px`,
			`${SIDEBAR_DEFAULT + 16}px`,
		]);
	});

	it("keeps a stored width inside a smaller window without forgetting it", () => {
		localStorage.setItem(KEY, "590");
		observer.restore();
		observer = mockResizeObserver(700);
		render(frame());
		expect(side().style.width).toBe("380px");
		expect(localStorage.getItem(KEY)).toBe("590");
	});

	it("ignores a stored width that is not a number", () => {
		localStorage.setItem(KEY, "wide");
		render(frame());
		expect(side().style.width).toBe(`${SIDEBAR_DEFAULT}px`);
	});

	it("shows no handle on a compact frame (the phone layout has no sidebar)", () => {
		observer.restore();
		observer = mockResizeObserver(500);
		render(frame());
		expect(screen.queryByRole("separator")).toBeNull();
	});

	it("is seen by a change that another tab makes", () => {
		render(frame());
		act(() => {
			localStorage.setItem(KEY, "300");
			window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
		});
		expect(side().style.width).toBe("300px");
	});
});
