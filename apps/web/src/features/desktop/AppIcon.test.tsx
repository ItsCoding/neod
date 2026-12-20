import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { axe } from "vitest-axe";
import { AppIcon } from "./AppIcon";

const URL1 = "/api/desktop/icon/aaaaaaaaaaaa?v=0123456789ab";
const URL2 = "/api/desktop/icon/aaaaaaaaaaaa?v=ba9876543210";

describe("AppIcon", () => {
	it("draws the glyph when the app has no icon of its own", () => {
		const { container } = render(<AppIcon name="globe" />);
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("svg.i")).not.toBeNull();
	});

	it("draws the app's own picture: same-origin, decorative, lazy, async, with a fixed box", () => {
		const { container } = render(<AppIcon name="globe" url={URL1} />);
		const img = container.querySelector("img");
		expect(img?.getAttribute("src")).toBe(URL1);
		// a relative URL: the browser asks the panel's own origin, never another host
		expect(new URL(img?.src ?? "").origin).toBe(window.location.origin);
		// decorative: the label next to it names the app
		expect(img?.getAttribute("alt")).toBe("");
		expect(img?.getAttribute("loading")).toBe("lazy");
		expect(img?.getAttribute("decoding")).toBe("async");
		// width and height are present, so the box is reserved before the picture arrives
		expect(img?.getAttribute("width")).toBe("64");
		expect(img?.getAttribute("height")).toBe("64");
		expect(img?.getAttribute("draggable")).toBe("false");
		expect(container.querySelector("svg.i")).toBeNull();
	});

	it("falls back to the built-in glyph when the picture does not load", () => {
		const { container } = render(<AppIcon name="monitor" url={URL1} />);
		fireEvent.error(container.querySelector("img") as HTMLImageElement);
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("svg.i")).not.toBeNull();
	});

	it("tries again when the server gives a new URL (the icon changed, or it only now has one)", () => {
		const { container, rerender } = render(<AppIcon name="globe" url={URL1} />);
		fireEvent.error(container.querySelector("img") as HTMLImageElement);
		expect(container.querySelector("img")).toBeNull();
		// the same URL stays failed
		rerender(<AppIcon name="globe" url={URL1} />);
		expect(container.querySelector("img")).toBeNull();
		rerender(<AppIcon name="globe" url={URL2} />);
		expect(container.querySelector("img")?.getAttribute("src")).toBe(URL2);
	});

	it("bare: nothing at all without a picture or after it failed (the window title bar)", () => {
		const none = render(<AppIcon name="globe" bare />);
		expect(none.container.innerHTML).toBe("");
		const { container } = render(<AppIcon name="globe" url={URL1} bare />);
		fireEvent.error(container.querySelector("img") as HTMLImageElement);
		expect(container.innerHTML).toBe("");
	});

	it("has no accessibility violations", async () => {
		const { container } = render(
			<button type="button" aria-label="Wiki">
				<AppIcon name="globe" url={URL1} />
			</button>,
		);
		expect((await axe(container)).violations).toEqual([]);
	});
});
