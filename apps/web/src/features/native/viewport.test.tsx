import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVisualViewport } from "./viewport";

class FakeViewport extends EventTarget {
	height = 800;
	offsetTop = 0;
}

function Probe() {
	useVisualViewport();
	return null;
}

const root = document.documentElement;
let viewport: FakeViewport;

beforeEach(() => {
	viewport = new FakeViewport();
	vi.stubGlobal("visualViewport", viewport);
	vi.stubGlobal("innerHeight", 800);
});
afterEach(() => {
	vi.unstubAllGlobals();
	root.style.removeProperty("--vvh");
	root.style.removeProperty("--kb");
	delete root.dataset.keyboard;
});

describe("useVisualViewport", () => {
	it("sets the visible height and no keyboard at first", () => {
		render(<Probe />);
		expect(root.style.getPropertyValue("--vvh")).toBe("800px");
		expect(root.style.getPropertyValue("--kb")).toBe("0px");
		expect(root.dataset.keyboard).toBeUndefined();
	});

	it("follows the soft keyboard: the visual viewport shrinks", () => {
		render(<Probe />);
		act(() => {
			viewport.height = 500;
			viewport.dispatchEvent(new Event("resize"));
		});
		expect(root.style.getPropertyValue("--vvh")).toBe("500px");
		expect(root.style.getPropertyValue("--kb")).toBe("300px");
		expect(root.dataset.keyboard).toBe("");
	});

	it("a scrolled visual viewport counts its offset", () => {
		render(<Probe />);
		act(() => {
			viewport.height = 500;
			viewport.offsetTop = 100;
			viewport.dispatchEvent(new Event("scroll"));
		});
		expect(root.style.getPropertyValue("--kb")).toBe("200px");
	});

	it("a small change (the address bar) is not a keyboard", () => {
		render(<Probe />);
		act(() => {
			viewport.height = 750;
			viewport.dispatchEvent(new Event("resize"));
		});
		expect(root.dataset.keyboard).toBeUndefined();
	});

	it("goes away with the shell", () => {
		const view = render(<Probe />);
		act(() => {
			viewport.height = 500;
			viewport.dispatchEvent(new Event("resize"));
		});
		view.unmount();
		expect(root.style.getPropertyValue("--vvh")).toBe("");
		expect(root.style.getPropertyValue("--kb")).toBe("");
		expect(root.dataset.keyboard).toBeUndefined();
		act(() => {
			viewport.height = 300;
			viewport.dispatchEvent(new Event("resize"));
		});
		expect(root.style.getPropertyValue("--vvh")).toBe("");
	});

	it("without a visual viewport nothing is set", () => {
		vi.stubGlobal("visualViewport", undefined);
		render(<Probe />);
		expect(root.style.getPropertyValue("--vvh")).toBe("");
	});
});
