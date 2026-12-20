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

// The app writes dates and times in the browser's locale (`Intl.DateTimeFormat` without one), so a test sees the locale of the
// machine it runs on: "14:35" on a developer's machine, "02:35 PM" on a CI runner. Tests that mean a locale pass it
// (`formatDayClock(moment, locale)`); every other formatter gets a fixed default here, a 24-hour one like the copy of the tests.
const TEST_LOCALE = "en-GB";
const RealDateTimeFormat = Intl.DateTimeFormat;
Intl.DateTimeFormat = new Proxy(RealDateTimeFormat, {
	apply: (
		target,
		_this,
		args: ConstructorParameters<typeof Intl.DateTimeFormat>,
	) => target(args[0] ?? TEST_LOCALE, args[1]),
	construct: (
		target,
		args: ConstructorParameters<typeof Intl.DateTimeFormat>,
	) => new target(args[0] ?? TEST_LOCALE, args[1]),
});

afterEach(() => {
	cleanup();
	localStorage.clear();
	document.documentElement.removeAttribute("data-theme");
});
