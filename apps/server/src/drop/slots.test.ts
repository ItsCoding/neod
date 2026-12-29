import { EventEmitter } from "node:events";
import { expect, test } from "vitest";
import { Slots } from "./slots.js";

const answer = (destroyed = false) =>
	Object.assign(new EventEmitter(), { destroyed }) as never as EventEmitter &
		Parameters<Slots["hold"]>[1];

test("so many places for each key and in all, and each comes back once when its answer closes", () => {
	const slots = new Slots(2, 3);
	const [a, b, c] = [answer(), answer(), answer()];
	expect(slots.hold("x", a)).toBe(true);
	expect(slots.hold("x", b)).toBe(true);
	expect(slots.hold("x", answer())).toBe(false);
	expect(slots.hold("y", c)).toBe(true);
	expect(slots.hold("z", answer())).toBe(false);
	a.emit("close");
	a.emit("close");
	expect(slots.size).toBe(2);
	expect(slots.hold("z", answer())).toBe(true);
	expect(slots.hold("x", answer())).toBe(false);
	b.emit("close");
	expect(slots.hold("x", answer())).toBe(true);
});

test("an answer that is over already keeps no place", () => {
	const slots = new Slots(1, 1);
	expect(slots.hold("x", answer(true))).toBe(true);
	expect(slots.size).toBe(0);
});
