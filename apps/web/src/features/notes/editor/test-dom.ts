// jsdom lacks a few layout APIs that Slate, Plate and Radix call while an editor is mounted. Stubs for tests only.
import { vi } from "vitest";

export function installEditorDom(): void {
	class Observer {
		observe() {}
		unobserve() {}
		disconnect() {}
		takeRecords() {
			return [];
		}
	}
	vi.stubGlobal("ResizeObserver", Observer);
	vi.stubGlobal("IntersectionObserver", Observer);
	const rect = () =>
		({
			x: 0,
			y: 0,
			width: 0,
			height: 0,
			top: 0,
			left: 0,
			right: 0,
			bottom: 0,
			toJSON() {},
		}) as DOMRect;
	Range.prototype.getBoundingClientRect = rect;
	Range.prototype.getClientRects = () =>
		({
			length: 0,
			item: () => null,
			[Symbol.iterator]: function* () {},
		}) as unknown as DOMRectList;
	Element.prototype.scrollIntoView = () => {};
	Element.prototype.hasPointerCapture = () => false;
	Element.prototype.setPointerCapture = () => {};
	Element.prototype.releasePointerCapture = () => {};
	document.elementFromPoint = () => null;
	// jsdom has no `isContentEditable`; Slate asks it before it accepts a paste or a drop.
	Object.defineProperty(HTMLElement.prototype, "isContentEditable", {
		configurable: true,
		get() {
			return this.closest("[contenteditable=true]") !== null;
		},
	});
}
