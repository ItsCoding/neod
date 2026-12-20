import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ATLAS_REPAINT_MS,
	CONTEXT_RETRIES,
	CONTEXT_RETRY_MS,
	CONTEXT_WINDOW_MS,
	createGpuRenderer,
	DEFAULT_RENDERER,
	type GpuAddon,
	RENDERER_KEY,
	readRenderer,
	useRenderer,
	writeRenderer,
} from "./renderer";

describe("the renderer choice of this browser", () => {
	beforeEach(() => localStorage.clear());
	afterEach(() => localStorage.clear());

	it("is the default until the owner chooses, and ignores junk in storage", () => {
		expect(readRenderer()).toBe(DEFAULT_RENDERER);
		localStorage.setItem(RENDERER_KEY, "turbo");
		expect(readRenderer()).toBe(DEFAULT_RENDERER);
	});

	it("is kept in localStorage and read back", () => {
		writeRenderer("standard");
		expect(localStorage.getItem(RENDERER_KEY)).toBe("standard");
		expect(readRenderer()).toBe("standard");
		writeRenderer("auto");
		expect(readRenderer()).toBe("auto");
	});

	it("the hook follows a change, also one made in another tab", () => {
		const { result } = renderHook(() => useRenderer());
		expect(result.current[0]).toBe(DEFAULT_RENDERER);
		act(() => result.current[1]("standard"));
		expect(result.current[0]).toBe("standard");
		act(() => {
			localStorage.setItem(RENDERER_KEY, "auto");
			window.dispatchEvent(new StorageEvent("storage", { key: RENDERER_KEY }));
		});
		expect(result.current[0]).toBe("auto");
	});
});

class FakeAddon implements GpuAddon {
	disposed = false;
	loss: () => void = () => {};
	added: () => void = () => {};
	removed: () => void = () => {};
	changed: () => void = () => {};
	activate() {}
	onContextLoss(cb: () => void) {
		this.loss = cb;
	}
	onAddTextureAtlasCanvas(cb: () => void) {
		this.added = cb;
	}
	onRemoveTextureAtlasCanvas(cb: () => void) {
		this.removed = cb;
	}
	onChangeTextureAtlas(cb: () => void) {
		this.changed = cb;
	}
	dispose() {
		this.disposed = true;
	}
}

function setup(failing = false) {
	const addons: FakeAddon[] = [];
	const term = {
		rows: 30,
		loaded: [] as unknown[],
		refreshes: [] as [number, number][],
		clears: 0,
		loadAddon(addon: unknown) {
			term.loaded.push(addon);
		},
		refresh(start: number, end: number) {
			term.refreshes.push([start, end]);
		},
		clearTextureAtlas() {
			term.clears += 1;
		},
	};
	const state = { failing };
	const renderer = createGpuRenderer(term, () => {
		if (state.failing) throw new Error("no WebGL2");
		const addon = new FakeAddon();
		addons.push(addon);
		return addon;
	});
	return { addons, term, renderer, state };
}

describe("the GPU renderer", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("is loaded on enable, once, and removed on disable", () => {
		const { addons, term, renderer } = setup();
		expect(renderer.active()).toBe(false);
		renderer.enable();
		renderer.enable();
		expect(addons).toHaveLength(1);
		expect(term.loaded).toEqual([addons[0]]);
		expect(renderer.active()).toBe(true);
		renderer.disable();
		expect(addons[0]?.disposed).toBe(true);
		expect(renderer.active()).toBe(false);
		renderer.enable();
		expect(addons).toHaveLength(2);
	});

	it("stays off, without an error, in a browser that has no WebGL2", () => {
		const { renderer, term } = setup(true);
		expect(() => renderer.enable()).not.toThrow();
		expect(renderer.active()).toBe(false);
		expect(term.loaded).toEqual([]);
		// the glyph cache calls are harmless without the GPU renderer
		expect(() => renderer.repaint()).not.toThrow();
	});

	it("redraws the viewport once, shortly after the atlas changed, however many events came", () => {
		const { addons, term, renderer } = setup();
		renderer.enable();
		const [addon] = addons;
		addon?.added();
		addon?.added();
		addon?.removed();
		addon?.changed();
		expect(term.refreshes).toEqual([]);
		vi.advanceTimersByTime(ATLAS_REPAINT_MS + 1);
		expect(term.refreshes).toEqual([[0, 29]]);
		// a later change starts a new round
		addon?.added();
		vi.advanceTimersByTime(ATLAS_REPAINT_MS + 1);
		expect(term.refreshes).toHaveLength(2);
		// without clearing the atlas: that is what the repaint after a font or pixel ratio change does
		expect(term.clears).toBe(0);
	});

	it("does not redraw for an atlas that is gone", () => {
		const { addons, term, renderer } = setup();
		renderer.enable();
		addons[0]?.added();
		renderer.disable();
		vi.advanceTimersByTime(1000);
		expect(term.refreshes).toEqual([]);
	});

	it("repaint drops the glyph cache and redraws", () => {
		const { term, renderer } = setup();
		renderer.enable();
		renderer.repaint();
		expect(term.clears).toBe(1);
		expect(term.refreshes).toEqual([[0, 29]]);
	});

	it("a repaint starts every terminal that draws with the GPU over, because they share one glyph atlas", () => {
		const a = setup();
		const b = setup();
		const dom = setup();
		a.renderer.enable();
		b.renderer.enable();
		a.renderer.repaint();
		expect(a.term.clears).toBe(1);
		expect(b.term.clears).toBe(1);
		expect(b.term.refreshes).toEqual([[0, 29]]);
		// A terminal on the DOM renderer has no atlas to start over.
		expect(dom.term.clears).toBe(0);
		b.renderer.repaint();
		expect(a.term.clears).toBe(2);
		// A disposed terminal is no longer reached.
		b.renderer.dispose();
		a.renderer.repaint();
		expect(b.term.clears).toBe(2);
		a.renderer.dispose();
		dom.renderer.dispose();
	});

	it("falls back to the DOM renderer on a lost context and makes the GPU renderer again a moment later", () => {
		const { addons, renderer } = setup();
		renderer.enable();
		addons[0]?.loss();
		expect(addons[0]?.disposed).toBe(true);
		expect(renderer.active()).toBe(false);
		vi.advanceTimersByTime(CONTEXT_RETRY_MS + 1);
		expect(addons).toHaveLength(2);
		expect(renderer.active()).toBe(true);
	});

	it("gives up after a context that keeps getting lost, and tries again when the owner switches it on", () => {
		const { addons, renderer } = setup();
		renderer.enable();
		for (let i = 0; i < CONTEXT_RETRIES; i++) {
			addons.at(-1)?.loss();
			vi.advanceTimersByTime(CONTEXT_RETRY_MS + 1);
		}
		expect(addons).toHaveLength(CONTEXT_RETRIES + 1);
		addons.at(-1)?.loss();
		vi.advanceTimersByTime(CONTEXT_RETRY_MS * 5);
		expect(addons).toHaveLength(CONTEXT_RETRIES + 1);
		expect(renderer.active()).toBe(false);
		// the owner's switch is not held back by it
		renderer.disable();
		renderer.enable();
		expect(renderer.active()).toBe(true);
	});

	it("counts lost contexts per minute, not for ever", () => {
		const { addons, renderer } = setup();
		renderer.enable();
		for (let i = 0; i < CONTEXT_RETRIES + 3; i++) {
			addons.at(-1)?.loss();
			vi.advanceTimersByTime(CONTEXT_WINDOW_MS);
		}
		expect(renderer.active()).toBe(true);
	});

	it("a pending retry is dropped when the owner switches to Standard", () => {
		const { addons, renderer } = setup();
		renderer.enable();
		addons[0]?.loss();
		renderer.disable();
		vi.advanceTimersByTime(CONTEXT_RETRY_MS * 3);
		expect(addons).toHaveLength(1);
		expect(renderer.active()).toBe(false);
	});

	it("ignores a context loss reported by an addon that was already replaced", () => {
		const { addons, renderer } = setup();
		renderer.enable();
		const old = addons[0];
		renderer.disable();
		renderer.enable();
		old?.loss();
		expect(renderer.active()).toBe(true);
		expect(addons[1]?.disposed).toBe(false);
	});
});
