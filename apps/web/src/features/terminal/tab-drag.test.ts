import { describe, expect, it } from "vitest";
import { decideTabDrop, type TabDragWindow } from "./tab-drag";

const area = { x: 0, y: 0, w: 1400, h: 800 };
const at = (terminal: string | null, x: number, y: number): TabDragWindow => ({
	terminal,
	bounds: { x, y, w: 500, h: 400 },
	bar: { x, y, w: 500, h: 38 },
});
/** Bottom to top: another app, the second Terminal window, and the one the tab is dragged from. */
const windows = [at(null, 700, 350), at("w1", 700, 100), at("main", 100, 100)];
const drop = (x: number, y: number, tabCount = 3, list = windows) =>
	decideTabDrop({
		pointer: { x, y },
		windows: list,
		source: "main",
		tabCount,
		area,
	});

describe("decideTabDrop", () => {
	it.each([
		["inside the source title bar", 200, 120],
		["24 px above it", 200, 76],
		["24 px below it", 200, 162],
	])("reorders %s", (_name, x, y) => {
		expect(drop(x, y)).toEqual({ kind: "reorder" });
	});

	it("docks on the title bar of another Terminal window", () => {
		expect(drop(900, 110)).toEqual({ kind: "dock", target: "w1" });
	});

	it("docks on another title bar that lies close to the source bar", () => {
		// cascaded windows: the other bar is 30 px above the source bar
		const cascaded = [at("w1", 70, 70), at("main", 100, 100)];
		expect(drop(200, 85, 3, cascaded)).toEqual({ kind: "dock", target: "w1" });
	});

	it("does not dock on a title bar another window covers", () => {
		const covered = [...windows, at(null, 700, 90)];
		expect(drop(900, 110, 3, covered)).toEqual({ kind: "undock" });
	});

	it.each([
		["on the desktop", 200, 700],
		["below the margin of the source bar", 200, 170],
		["on the body of another Terminal window", 900, 300],
		["on another app", 900, 600],
		["left of the source bar", 50, 120],
	])("undocks %s", (_name, x, y) => {
		expect(drop(x, y)).toEqual({ kind: "undock" });
	});

	it.each([
		[12, "left"],
		[1388, "right"],
	])("tiles within 12 px of an edge (x=%i)", (x, zone) => {
		expect(drop(x, 700)).toEqual({ kind: "tile", zone });
	});

	it.each([
		["in its own bar", 200, 120],
		["on the desktop", 200, 700],
		["at the screen edge", 3, 700],
		["on the body of another window", 900, 300],
	])("moves the window with one tab %s", (_name, x, y) => {
		expect(drop(x, y, 1)).toEqual({ kind: "move" });
	});

	it("still docks the only tab of a window", () => {
		expect(drop(900, 110, 1)).toEqual({ kind: "dock", target: "w1" });
	});
});
