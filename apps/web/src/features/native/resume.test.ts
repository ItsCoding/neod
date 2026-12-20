import { afterEach, describe, expect, it, vi } from "vitest";
import { onResume } from "./resume";

function visibility(state: "visible" | "hidden") {
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => state,
	});
	document.dispatchEvent(new Event("visibilitychange"));
}

function pageshow(persisted: boolean) {
	const event = new Event("pageshow") as Event & { persisted: boolean };
	Object.defineProperty(event, "persisted", { value: persisted });
	window.dispatchEvent(event);
}

afterEach(() => visibility("visible"));

describe("onResume", () => {
	it("fires once when the page comes back to the foreground", () => {
		const cb = vi.fn();
		const off = onResume(cb);
		visibility("hidden");
		expect(cb).not.toHaveBeenCalled();
		visibility("visible");
		expect(cb).toHaveBeenCalledOnce();
		off();
	});

	it("fires on every return", () => {
		const cb = vi.fn();
		const off = onResume(cb);
		visibility("hidden");
		visibility("visible");
		visibility("hidden");
		visibility("visible");
		expect(cb).toHaveBeenCalledTimes(2);
		off();
	});

	it("fires when a page comes back from the back/forward cache", () => {
		const cb = vi.fn();
		const off = onResume(cb);
		pageshow(true);
		expect(cb).toHaveBeenCalledOnce();
		off();
	});

	it("a first load (pageshow that is not persisted) is no resume", () => {
		const cb = vi.fn();
		const off = onResume(cb);
		pageshow(false);
		expect(cb).not.toHaveBeenCalled();
		off();
	});

	it("stops after it is removed", () => {
		const cb = vi.fn();
		const off = onResume(cb);
		off();
		visibility("hidden");
		visibility("visible");
		pageshow(true);
		expect(cb).not.toHaveBeenCalled();
	});
});
