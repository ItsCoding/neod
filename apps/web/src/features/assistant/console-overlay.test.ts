import { describe, expect, it } from "vitest";
import {
	actionSpace,
	actionText,
	agoLabel,
	CHIP_MS,
	mapPoint,
	NO_OVERLAY,
	overlayView,
	scaleFactor,
	screenBox,
	VIRTUAL,
} from "./console-overlay";
import type { ConsoleActionView } from "./run-view";

const click = (over: Partial<ConsoleActionView> = {}): ConsoleActionView => ({
	machine: "web01",
	kind: "click",
	x: 640,
	y: 360,
	label: "",
	at: 1,
	...over,
});

const box = { left: 0, top: 0, width: 640, height: 360 };

describe("the space the Assistant's coordinates live in", () => {
	it("is the screenshot the model saw, then the guest's own screen, then the 1280x720 virtual screen", () => {
		const shot = { width: 1280, height: 720 };
		const guest = { width: 1920, height: 1080 };
		expect(actionSpace({ shot, guest })).toEqual(shot);
		expect(actionSpace({ shot: null, guest })).toEqual(guest);
		expect(actionSpace({ shot: null, guest: null })).toEqual(VIRTUAL);
		// a size that cannot be used is no size
		expect(
			actionSpace({ shot: { width: 0, height: 720 }, guest: null }),
		).toEqual(VIRTUAL);
		expect(
			actionSpace({ shot: { width: Number.NaN, height: 1 }, guest }),
		).toEqual(guest);
	});

	it("keeps the per-machine scale factor as screenshot pixels per guest pixel", () => {
		expect(
			scaleFactor({ width: 1280, height: 720 }, { width: 1920, height: 1080 }),
		).toBeCloseTo(2 / 3);
		expect(
			scaleFactor({ width: 1024, height: 768 }, { width: 1024, height: 768 }),
		).toBe(1);
		expect(scaleFactor(null, { width: 1024, height: 768 })).toBeNull();
		expect(scaleFactor({ width: 1024, height: 768 }, null)).toBeNull();
	});
});

describe("mapping a screenshot point to the pane", () => {
	const space = { width: 1280, height: 720 };

	it("keeps the share of the screenshot whatever the pane's scale is", () => {
		const at = { x: 320, y: 180 };
		expect(
			mapPoint(at, space, { left: 0, top: 0, width: 640, height: 360 }),
		).toEqual({ left: 160, top: 90 });
		expect(
			mapPoint(at, space, { left: 0, top: 0, width: 1280, height: 720 }),
		).toEqual({ left: 320, top: 180 });
		expect(
			mapPoint(at, space, { left: 0, top: 0, width: 320, height: 180 }),
		).toEqual({ left: 80, top: 45 });
	});

	it("adds the offset of a letterboxed screen", () => {
		// a 4:3 guest in a wide pane: bars left and right
		expect(
			mapPoint({ x: 640, y: 360 }, space, {
				left: 100,
				top: 10,
				width: 480,
				height: 270,
			}),
		).toEqual({ left: 340, top: 145 });
	});

	it("uses the screenshot's size, not the guest's, when the model saw a scaled picture", () => {
		// 1920x1080 guest, the model saw 1280x720: its (640, 360) is the guest's middle (960, 540)
		const shot = { width: 1280, height: 720 };
		const guest = { width: 1920, height: 1080 };
		const space2 = actionSpace({ shot, guest });
		expect(mapPoint({ x: 640, y: 360 }, space2, box)).toEqual({
			left: 320,
			top: 180,
		});
		// without the screenshot's size the same point would land wrong (a third further out)
		const wrong = mapPoint(
			{ x: 640, y: 360 },
			actionSpace({ shot: null, guest }),
			box,
		);
		expect(wrong.left).toBeCloseTo(213.33, 1);
	});

	it("keeps a point outside the screenshot on the screen's edge", () => {
		expect(mapPoint({ x: 5000, y: -3 }, space, box)).toEqual({
			left: 640,
			top: 0,
		});
	});
});

describe("the screen's box", () => {
	it("is the canvas's rectangle relative to the pane, or the whole pane while there is no canvas", () => {
		const pane = { left: 50, top: 80, width: 700, height: 400 };
		expect(
			screenBox(pane, { left: 70, top: 90, width: 640, height: 360 }),
		).toEqual({ left: 20, top: 10, width: 640, height: 360 });
		expect(screenBox(pane, null)).toEqual({
			left: 0,
			top: 0,
			width: 700,
			height: 400,
		});
		expect(screenBox(pane, { left: 0, top: 0, width: 0, height: 0 })).toEqual({
			left: 0,
			top: 0,
			width: 700,
			height: 400,
		});
	});
});

describe("what the overlay draws", () => {
	const base = {
		mode: "driving" as const,
		machine: "web01",
		action: click(),
		space: VIRTUAL,
		box,
		arrivedAt: 1000,
		now: 1500,
	};

	it("draws the ring at the mapped place, the chip and the last action line while a run drives", () => {
		const view = overlayView(base);
		expect(view.marker).toMatchObject({ left: 320, top: 180, dim: false });
		expect(view.chip).toEqual({
			text: "Assistant: click (640, 360)",
			on: true,
		});
		expect(view.last).toEqual({
			text: "Assistant: click (640, 360)",
			ago: "just now",
		});
	});

	it("draws nothing when no run is active: no stale pointer after a run ends or is stopped", () => {
		expect(overlayView({ ...base, mode: "idle" })).toBe(NO_OVERLAY);
	});

	it("draws nothing for an action on another machine than the pane shows", () => {
		expect(overlayView({ ...base, machine: "db01" })).toBe(NO_OVERLAY);
		expect(overlayView({ ...base, machine: null })).toBe(NO_OVERLAY);
	});

	it("draws nothing without an action", () => {
		expect(overlayView({ ...base, action: null })).toBe(NO_OVERLAY);
	});

	it("fades the chip after a few seconds but keeps the ring and the line", () => {
		const late = overlayView({ ...base, now: 1000 + CHIP_MS + 1 });
		expect(late.chip?.on).toBe(false);
		expect(late.marker).not.toBeNull();
		expect(late.last?.ago).toBe("4 s ago");
	});

	it("dims the ring and hides the chip while the owner holds control", () => {
		const view = overlayView({ ...base, mode: "owner" });
		expect(view.marker?.dim).toBe(true);
		expect(view.chip?.on).toBe(false);
	});

	it("an action without a place (a key press) has a chip and a line but no ring", () => {
		const view = overlayView({
			...base,
			action: click({ kind: "key", x: null, y: null, label: "Press Enter" }),
		});
		expect(view.marker).toBeNull();
		expect(view.chip).toEqual({ text: "Press Enter", on: true });
		expect(view.last?.text).toBe("Press Enter");
	});

	it("has no ring while the screen's box is unknown", () => {
		expect(overlayView({ ...base, box: null }).marker).toBeNull();
		expect(
			overlayView({ ...base, box: { left: 0, top: 0, width: 0, height: 0 } })
				.marker,
		).toBeNull();
	});

	it("opens the chip to the left and upwards near the right and bottom edges", () => {
		const corner = overlayView({
			...base,
			action: click({ x: 1270, y: 715 }),
		}).marker;
		expect(corner).toMatchObject({ flipLeft: true, flipUp: true });
		const middle = overlayView(base).marker;
		expect(middle).toMatchObject({ flipLeft: false, flipUp: false });
	});

	it("follows a resize of the pane: the same action lands at the same share of the new box", () => {
		const small = overlayView({
			...base,
			box: { left: 0, top: 0, width: 320, height: 180 },
		});
		const big = overlayView({
			...base,
			box: { left: 0, top: 0, width: 960, height: 540 },
		});
		expect(small.marker?.left).toBe(160);
		expect(big.marker?.left).toBe(480);
	});
});

describe("words", () => {
	it("says how long ago", () => {
		expect(agoLabel(0)).toBe("just now");
		expect(agoLabel(2400)).toBe("just now");
		expect(agoLabel(12_000)).toBe("12 s ago");
		expect(agoLabel(61_000)).toBe("1 min ago");
		expect(agoLabel(-5)).toBe("just now");
	});

	it("uses the server's label, or the kind and the place", () => {
		expect(actionText(click({ label: "Click Continue" }))).toBe(
			"Click Continue",
		);
		expect(actionText(click())).toBe("Assistant: click (640, 360)");
		expect(actionText(click({ kind: "type", x: null, y: null }))).toBe(
			"Assistant: type",
		);
	});
});
