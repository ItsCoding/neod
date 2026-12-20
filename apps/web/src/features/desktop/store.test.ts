import { defaultDesktopPrefs } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
import { applyPrefs, createController } from "./store";

describe("applyPrefs", () => {
	it("changes the preferences and follows placement.dock with the Dock's pins", () => {
		const onPrefsChange = vi.fn();
		const controller = createController({ pins: [], onPrefsChange });
		const next = defaultDesktopPrefs();
		next.placement.dock = ["builtin:docker", "svc:aaaaaaaaaaaa"];
		applyPrefs(controller, next);
		expect(controller.pins.get()).toEqual([
			"builtin:docker",
			"svc:aaaaaaaaaaaa",
		]);
		expect(controller.prefs.get()).toBe(next);
		expect(onPrefsChange).toHaveBeenCalledWith(next);
	});

	it("leaves the pins alone when the dock placement is the same list", () => {
		const controller = createController({ pins: ["builtin:docker"] });
		const pins = controller.pins.get();
		const next = defaultDesktopPrefs();
		next.placement.dock = ["builtin:docker"];
		applyPrefs(controller, next);
		expect(controller.pins.get()).toBe(pins);
	});
});

describe("confirmLeave", () => {
	// m-1: leaving the page (a reload) asks the same guards a window close asks, and closes nothing.
	it("is true without any guard", async () => {
		expect(await createController({}).confirmLeave()).toBe(true);
	});

	it("asks the close guards of every window, and keeps their windows and their guards", async () => {
		const controller = createController({});
		const a = vi.fn(() => true);
		const b = vi.fn(async () => true);
		controller.registerCloseGuard("w1", a);
		controller.registerCloseGuard("w2", b);
		expect(await controller.confirmLeave()).toBe(true);
		expect(a).toHaveBeenCalledTimes(1);
		expect(b).toHaveBeenCalledTimes(1);
		// the guards stay: a later close still asks
		expect(await controller.confirmLeave()).toBe(true);
		expect(a).toHaveBeenCalledTimes(2);
	});

	it("is false as soon as one guard says no, and asks no further", async () => {
		const controller = createController({});
		const no = vi.fn(async () => false);
		const later = vi.fn(() => true);
		controller.registerCloseGuard("w1", no);
		controller.registerCloseGuard("w2", later);
		expect(await controller.confirmLeave()).toBe(false);
		expect(later).not.toHaveBeenCalled();
	});
});
