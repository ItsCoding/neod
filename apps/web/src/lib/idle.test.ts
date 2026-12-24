import { afterEach, describe, expect, it, vi } from "vitest";
import { isIdle, onIdleChange, startIdleWatch } from "@/lib/idle";

const root = document.documentElement;

function setFocus(focused: boolean) {
	vi.spyOn(document, "hasFocus").mockReturnValue(focused);
}
function setVisibility(state: "visible" | "hidden") {
	vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
}

describe("startIdleWatch", () => {
	let stop: (() => void) | undefined;
	afterEach(() => {
		stop?.();
		vi.restoreAllMocks();
	});

	it("sets data-idle on the root on blur and removes it on focus", () => {
		setFocus(true);
		stop = startIdleWatch();
		expect(root.hasAttribute("data-idle")).toBe(false);
		expect(isIdle()).toBe(false);

		setFocus(false);
		window.dispatchEvent(new Event("blur"));
		expect(root.hasAttribute("data-idle")).toBe(true);
		expect(isIdle()).toBe(true);

		setFocus(true);
		window.dispatchEvent(new Event("focus"));
		expect(root.hasAttribute("data-idle")).toBe(false);
		expect(isIdle()).toBe(false);
	});

	it("is idle while the page is hidden, even with focus, and starts idle in an unfocused window", () => {
		setFocus(false);
		stop = startIdleWatch();
		expect(root.hasAttribute("data-idle")).toBe(true);

		setFocus(true);
		window.dispatchEvent(new Event("focus"));
		expect(root.hasAttribute("data-idle")).toBe(false);

		setVisibility("hidden");
		document.dispatchEvent(new Event("visibilitychange"));
		expect(root.hasAttribute("data-idle")).toBe(true);

		setVisibility("visible");
		document.dispatchEvent(new Event("visibilitychange"));
		expect(root.hasAttribute("data-idle")).toBe(false);
	});

	it("stays awake when the blur only moved the focus into an iframe (the document still has focus)", () => {
		setFocus(true);
		stop = startIdleWatch();
		window.dispatchEvent(new Event("blur"));
		expect(root.hasAttribute("data-idle")).toBe(false);
	});

	describe("focus inside an iframe", () => {
		let frame: HTMLIFrameElement;
		afterEach(() => {
			frame?.remove();
			vi.useRealTimers();
		});

		it("goes idle once the document loses focus, asked once per second, and awake again when it returns", () => {
			vi.useFakeTimers();
			frame = document.createElement("iframe");
			document.body.append(frame);
			frame.focus();
			expect(document.activeElement).toBe(frame);
			setFocus(true);
			stop = startIdleWatch();
			window.dispatchEvent(new Event("blur"));
			vi.advanceTimersByTime(0);
			expect(root.hasAttribute("data-idle")).toBe(false);

			// the user switches to another app: no event reaches the parent
			setFocus(false);
			vi.advanceTimersByTime(1000);
			expect(root.hasAttribute("data-idle")).toBe(true);
			expect(isIdle()).toBe(true);

			// and comes back into the iframe: again no event
			setFocus(true);
			vi.advanceTimersByTime(1000);
			expect(root.hasAttribute("data-idle")).toBe(false);
		});

		it("stops asking when the focus is not in an iframe", () => {
			vi.useFakeTimers();
			setFocus(true);
			stop = startIdleWatch();
			expect(vi.getTimerCount()).toBe(0);
			frame = document.createElement("iframe");
			document.body.append(frame);
			frame.focus();
			window.dispatchEvent(new Event("blur"));
			vi.advanceTimersByTime(0);
			expect(vi.getTimerCount()).toBe(1);
			frame.remove();
			expect(document.activeElement).not.toBe(frame);
			vi.advanceTimersByTime(1000);
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	describe("touch-only devices", () => {
		afterEach(() => {
			// biome-ignore lint/suspicious/noExplicitAny: removing the stub again
			(window as any).matchMedia = undefined;
		});
		function touch(coarse: boolean, fine: boolean) {
			window.matchMedia = ((q: string) => ({
				matches: q.includes("any-pointer: fine")
					? fine
					: q.includes("pointer: coarse")
						? coarse
						: false,
			})) as unknown as typeof window.matchMedia;
		}

		it("only a hidden page is idle, focus is ignored", () => {
			touch(true, false);
			setFocus(false);
			stop = startIdleWatch();
			expect(root.hasAttribute("data-idle")).toBe(false);
			window.dispatchEvent(new Event("blur"));
			expect(root.hasAttribute("data-idle")).toBe(false);
			setVisibility("hidden");
			document.dispatchEvent(new Event("visibilitychange"));
			expect(root.hasAttribute("data-idle")).toBe(true);
			setVisibility("visible");
			document.dispatchEvent(new Event("visibilitychange"));
			expect(root.hasAttribute("data-idle")).toBe(false);
		});

		it("follows a change of pointer: a mouse attached or taken away", () => {
			let fine = false;
			const changed = new Set<() => void>();
			window.matchMedia = ((q: string) => ({
				get matches() {
					return q.includes("any-pointer: fine")
						? fine
						: q.includes("pointer: coarse");
				},
				addEventListener: (_: string, fn: () => void) => changed.add(fn),
				removeEventListener: (_: string, fn: () => void) => changed.delete(fn),
			})) as unknown as typeof window.matchMedia;
			setFocus(false);
			stop = startIdleWatch();
			expect(root.hasAttribute("data-idle")).toBe(false);
			// a mouse: now "visible but unfocused" exists, and it is idle
			fine = true;
			for (const fn of changed) fn();
			expect(root.hasAttribute("data-idle")).toBe(true);
			fine = false;
			for (const fn of changed) fn();
			expect(root.hasAttribute("data-idle")).toBe(false);
			stop();
			expect(changed.size).toBe(0);
		});

		it("a coarse primary pointer with a mouse attached still follows focus", () => {
			touch(true, true);
			setFocus(false);
			stop = startIdleWatch();
			expect(root.hasAttribute("data-idle")).toBe(true);
		});
	});

	it("writes the attribute only when the state changes", () => {
		setFocus(true);
		stop = startIdleWatch();
		const set = vi.spyOn(root, "setAttribute");
		const remove = vi.spyOn(root, "removeAttribute");
		window.dispatchEvent(new Event("focus"));
		window.dispatchEvent(new Event("focus"));
		expect(set).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
		setFocus(false);
		window.dispatchEvent(new Event("blur"));
		window.dispatchEvent(new Event("blur"));
		expect(set).toHaveBeenCalledTimes(1);
	});

	it("tells subscribers about changes only, and stops after unsubscribe", () => {
		setFocus(true);
		stop = startIdleWatch();
		const seen: boolean[] = [];
		const off = onIdleChange((idle) => seen.push(idle));
		window.dispatchEvent(new Event("focus"));
		setFocus(false);
		window.dispatchEvent(new Event("blur"));
		window.dispatchEvent(new Event("blur"));
		setFocus(true);
		window.dispatchEvent(new Event("focus"));
		off();
		setFocus(false);
		window.dispatchEvent(new Event("blur"));
		expect(seen).toEqual([true, false]);
	});

	it("stop removes the attribute and the listeners", () => {
		setFocus(false);
		const end = startIdleWatch();
		expect(root.hasAttribute("data-idle")).toBe(true);
		end();
		expect(root.hasAttribute("data-idle")).toBe(false);
		window.dispatchEvent(new Event("blur"));
		expect(root.hasAttribute("data-idle")).toBe(false);
	});
});
