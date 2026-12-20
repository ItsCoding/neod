import { act } from "@testing-library/react";

type Entry = {
	target: Element;
	contentRect: { width: number; height: number };
};

/** What the environment had before any mock (jsdom has none). */
const ORIGINAL = globalThis.ResizeObserver;

/**
 * A `ResizeObserver` for jsdom, which has none. Like the real one it reports once when an element starts to be observed
 * (with `width()`), and again on `resize(width)`. `restore()` removes it.
 */
export function mockResizeObserver(initialWidth = 0) {
	let current = initialWidth;
	const observers = new Set<{
		callback: (entries: Entry[]) => void;
		targets: Set<Element>;
	}>();
	const entryOf = (target: Element): Entry => ({
		target,
		contentRect: { width: current, height: 0 },
	});
	globalThis.ResizeObserver = class {
		private readonly record: {
			callback: (entries: Entry[]) => void;
			targets: Set<Element>;
		};
		constructor(callback: (entries: Entry[]) => void) {
			this.record = { callback, targets: new Set() };
			observers.add(this.record);
		}
		observe(target: Element) {
			this.record.targets.add(target);
			this.record.callback([entryOf(target)]);
		}
		unobserve(target: Element) {
			this.record.targets.delete(target);
		}
		disconnect() {
			this.record.targets.clear();
			observers.delete(this.record);
		}
	} as unknown as typeof ResizeObserver;
	return {
		/** Every observed element is now `width` wide. */
		resize(width: number) {
			current = width;
			act(() => {
				for (const o of observers) {
					for (const target of o.targets) o.callback([entryOf(target)]);
				}
			});
		},
		restore() {
			if (ORIGINAL) globalThis.ResizeObserver = ORIGINAL;
			else
				(globalThis as { ResizeObserver?: unknown }).ResizeObserver = undefined;
		},
	};
}
