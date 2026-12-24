import { act, render, screen } from "@testing-library/react";
import { type RefObject, useLayoutEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteCursors } from "./ui/remote-cursors";

// What `useRemoteCursorOverlayPositions` of @slate-yjs/react does (see its dist/index.js): it reads rectangles of the text
// in VIEWPORT coordinates and subtracts the top left corner of the box it is given as `containerRef` (nothing when there is
// none). The overlay is then drawn inside the editor container, so the result is only right when the box it was given is the
// overlay's own origin. The stand-in below does exactly that subtraction, for a caret the text puts at (300, 200) in the
// viewport.
const TEXT_AT = { x: 300, y: 200 };
// The hook's `refresh` (it forgets the measured positions and measures again): the test counts the calls.
const refresh = vi.fn();
vi.mock("@slate-yjs/react", () => ({
	useRemoteCursorOverlayPositions: (options?: {
		containerRef?: RefObject<HTMLElement | null>;
	}) => {
		const [caret, setCaret] = useState<{ left: number; top: number } | null>(
			null,
		);
		useLayoutEffect(() => {
			const box = options?.containerRef?.current?.getBoundingClientRect();
			setCaret({
				left: TEXT_AT.x - (box?.x ?? 0),
				top: TEXT_AT.y - (box?.y ?? 0),
			});
		}, [options?.containerRef]);
		return [
			caret
				? [
						{
							clientId: 7,
							data: { name: "PC", color: "#d97706" },
							selectionRects: [],
							caretPosition: { ...caret, height: 20 },
						},
					]
				: [],
			refresh,
		];
	},
}));

afterEach(() => {
	vi.restoreAllMocks();
	refresh.mockClear();
});

describe("remote cursors", () => {
	it("are drawn relative to the box the position hook measured against, so they land on the text", () => {
		// The editor container sits at (100, 50) in the viewport (sidebar and header left of and above it).
		const origin = { x: 100, y: 50 };
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
			function (this: HTMLElement) {
				const at = this.hasAttribute("data-remote-cursors")
					? origin
					: { x: 0, y: 0 };
				return new DOMRect(at.x, at.y, 800, 600);
			},
		);
		const { container } = render(
			<div style={{ position: "relative" }}>
				<RemoteCursors />
			</div>,
		);
		const caret = container.querySelector<HTMLElement>("[data-remote-caret]");
		expect(caret).not.toBeNull();
		// Viewport (300, 200) minus the overlay's own corner (100, 50): where the text is, inside the container.
		expect(caret?.style.left).toBe("200px");
		expect(caret?.style.top).toBe("150px");
		expect(screen.getByText("PC")).toBeTruthy();
	});

	it("keep the overlay as large as the container so the hook can follow its resizes, and out of the way of the pointer", () => {
		const { container } = render(<RemoteCursors />);
		const overlay = container.querySelector("[data-remote-cursors]");
		expect(overlay?.className).toContain("absolute");
		expect(overlay?.className).toContain("inset-0");
		expect(overlay?.className).toContain("pointer-events-none");
	});

	it("moves with the container when it moves", () => {
		let origin = { x: 100, y: 50 };
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
			function (this: HTMLElement) {
				return this.hasAttribute("data-remote-cursors")
					? new DOMRect(origin.x, origin.y, 800, 600)
					: new DOMRect(0, 0, 0, 0);
			},
		);
		const view = render(<RemoteCursors />);
		origin = { x: 0, y: 0 };
		act(() => view.rerender(<RemoteCursors key="again" />));
		const caret = view.container.querySelector<HTMLElement>(
			"[data-remote-caret]",
		);
		expect(caret?.style.left).toBe("300px");
		expect(caret?.style.top).toBe("200px");
	});

	// A container that does not grow with the text (a window's scrolling column) never resizes, so the hook's own refresh on
	// resize does not run when text is typed above a cursor: the cursor stays where its text was. The text's changes refresh it.
	it("measure again when the text beside the overlay changes, and not for their own redraw", async () => {
		const { container } = render(
			<div>
				<div id="text">one</div>
				<RemoteCursors />
			</div>,
		);
		const text = container.querySelector("#text") as HTMLElement;
		await act(async () => {
			text.append(document.createTextNode(" typed above"));
			await Promise.resolve();
		});
		expect(refresh).toHaveBeenCalled();
		refresh.mockClear();
		const overlay = container.querySelector("[data-remote-cursors]");
		await act(async () => {
			overlay?.append(document.createElement("i"));
			await Promise.resolve();
		});
		expect(refresh).not.toHaveBeenCalled();
	});

	it("measure again when the page changes its width, which moves the text", async () => {
		const { container } = render(
			<div>
				<div id="text">one</div>
				<RemoteCursors />
			</div>,
		);
		await act(async () => {
			container.querySelector("#text")?.setAttribute("data-width", "full");
			await Promise.resolve();
		});
		expect(refresh).toHaveBeenCalled();
	});
});
