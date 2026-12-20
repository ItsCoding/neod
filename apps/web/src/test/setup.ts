import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";

// A `findBy` waits for the screen to settle; the default second is short when the whole suite loads the machine.
configure({ asyncUtilTimeout: 3000 });

// Newer jsdom ships a `matchMedia` that answers "light" for the system theme. The tests were written for a window without
// one (the app then falls back to dark) and install their own through `mockViewport`; keep that default.
Object.defineProperty(window, "matchMedia", {
	value: undefined,
	writable: true,
	configurable: true,
});

// Newer jsdom implements pointer capture and throws for the synthetic pointer ids the tests fire; capture is a no-op here.
if (navigator.userAgent.includes("jsdom")) {
	Element.prototype.setPointerCapture = () => {};
	Element.prototype.releasePointerCapture = () => {};
	Element.prototype.hasPointerCapture = () => false;
}

afterEach(() => {
	cleanup();
	localStorage.clear();
	document.documentElement.removeAttribute("data-theme");
});
