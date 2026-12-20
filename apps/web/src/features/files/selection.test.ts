import { describe, expect, it } from "vitest";
import {
	clickRow,
	NOTHING,
	prune,
	range,
	selectAll,
	toggle,
} from "./selection";

const order = ["a", "b", "c", "d", "e"];
const list = (c: { names: ReadonlySet<string> }) => [...c.names].sort();

describe("selection", () => {
	it("toggles a name and remembers it as the anchor", () => {
		const one = toggle(NOTHING, "b");
		expect(list(one)).toEqual(["b"]);
		expect(one.anchor).toBe("b");
		expect(list(toggle(one, "b"))).toEqual([]);
		expect(list(toggle(one, "d"))).toEqual(["b", "d"]);
	});

	it("does not change the object it was given", () => {
		const one = toggle(NOTHING, "b");
		toggle(one, "c");
		expect(list(one)).toEqual(["b"]);
		expect(NOTHING.names.size).toBe(0);
	});

	it("ticks a range from the anchor in either direction", () => {
		const anchored = toggle(NOTHING, "b");
		expect(list(range(anchored, order, "d", false))).toEqual(["b", "c", "d"]);
		expect(list(range(anchored, order, "a", false))).toEqual(["a", "b"]);
		// the anchor stays where it was, so a second shift-click moves the end of the range
		const first = range(anchored, order, "d", false);
		expect(list(range(first, order, "c", false))).toEqual(["b", "c"]);
	});

	it("keeps what was ticked when asked to", () => {
		const start = toggle(toggle(NOTHING, "a"), "e");
		expect(list(range(start, order, "c", true))).toEqual(["a", "c", "d", "e"]);
		expect(list(range(start, order, "c", false))).toEqual(["c", "d", "e"]);
	});

	it("starts a range at the first row when nothing was ticked", () => {
		expect(list(range(NOTHING, order, "c", false))).toEqual(["a", "b", "c"]);
	});

	it("ignores a range to a name that is not there", () => {
		const one = toggle(NOTHING, "a");
		expect(range(one, order, "zz", false)).toBe(one);
	});

	it("selects all in the order shown", () => {
		expect(list(selectAll(order))).toEqual(order);
		expect(selectAll([]).names.size).toBe(0);
	});

	it("drops names that left the list, and keeps the same object when none did", () => {
		const some = range(toggle(NOTHING, "a"), order, "c", false);
		expect(prune(some, order)).toBe(some);
		const pruned = prune(some, ["a", "c", "x"]);
		expect(list(pruned)).toEqual(["a", "c"]);
		expect(prune(NOTHING, [])).toBe(NOTHING);
		const gone = prune(toggle(NOTHING, "a"), ["x"]);
		expect(gone.names.size).toBe(0);
		expect(gone.anchor).toBeNull();
	});

	describe("a click on a row", () => {
		const plain = { shift: false, toggle: false };
		it("leaves the ticks alone, except in select mode", () => {
			expect(clickRow(NOTHING, order, "b", plain, false)).toBeNull();
			expect(
				list(clickRow(NOTHING, order, "b", plain, true) ?? NOTHING),
			).toEqual(["b"]);
		});
		it("flips the row with ctrl or command", () => {
			const next = clickRow(
				NOTHING,
				order,
				"b",
				{ shift: false, toggle: true },
				false,
			);
			expect(list(next ?? NOTHING)).toEqual(["b"]);
		});
		it("ticks a range with shift, and adds it with shift and ctrl", () => {
			const start = toggle(NOTHING, "a");
			expect(
				list(
					clickRow(start, order, "c", { shift: true, toggle: false }, false) ??
						NOTHING,
				),
			).toEqual(["a", "b", "c"]);
			const more = toggle(start, "e");
			expect(
				list(
					clickRow(more, order, "c", { shift: true, toggle: true }, false) ??
						NOTHING,
				),
			).toEqual(["a", "c", "d", "e"]);
		});
	});
});
