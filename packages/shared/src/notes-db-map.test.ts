import { describe, expect, it } from "vitest";
import { EntryMap, orderBetween } from "./notes-db-map.js";

describe("EntryMap", () => {
	const item = (id: string) => ({ id });

	it("never changes the map it came from", () => {
		const a = EntryMap.from([item("a"), item("b")]);
		const b = a.set(item("c")).delete("a");
		expect(a.size).toBe(2);
		expect(a.get("a")).toEqual(item("a"));
		expect(a.has("c")).toBe(false);
		expect(b.size).toBe(2);
		expect([...b.values()].map((e) => e.id).sort()).toEqual(["b", "c"]);
	});

	it("replaces without growing", () => {
		const a = EntryMap.from([{ id: "a", n: 1 }]);
		const b = a.set({ id: "a", n: 2 });
		expect(b.size).toBe(1);
		expect(b.get("a")?.n).toBe(2);
		expect(a.get("a")?.n).toBe(1);
	});

	it("is not fooled by names of the prototype", () => {
		const a = EntryMap.from([] as { id: string }[]);
		expect(a.get("constructor")).toBeUndefined();
		expect(a.has("__proto__")).toBe(false);
		expect(a.set(item("__proto__")).get("__proto__")).toEqual(
			item("__proto__"),
		);
	});

	it("keeps thousands", () => {
		let map = EntryMap.from([] as { id: string }[]);
		for (let i = 0; i < 3000; i++) map = map.set(item(`e${i}`));
		expect(map.size).toBe(3000);
		expect(map.get("e2999")).toEqual(item("e2999"));
	});
});

describe("orderBetween", () => {
	const check = (a: string | null, b: string | null) => {
		const k = orderBetween(a, b);
		if (a !== null) expect(k > a).toBe(true);
		if (b !== null) expect(k < b).toBe(true);
		expect(k).toMatch(/^[0-9a-z]{0,199}[1-9a-z]$/);
		return k;
	};

	it("stays short when appending 10,000 times", () => {
		let last: string | null = null;
		for (let i = 0; i < 10_000; i++) last = check(last, null);
		expect((last as unknown as string).length).toBeLessThanOrEqual(12);
	});

	it("stays short when putting on top 10,000 times", () => {
		let first: string | null = null;
		for (let i = 0; i < 10_000; i++) first = check(null, first);
		expect((first as unknown as string).length).toBeLessThanOrEqual(12);
	});

	it("finds room between two keys again and again", () => {
		const a = orderBetween(null, null);
		let b = orderBetween(a, null);
		for (let i = 0; i < 100; i++) b = check(a, b);
		let c = orderBetween(a, null);
		let low = a;
		for (let i = 0; i < 100; i++) low = check(low, c);
		c = check(low, c);
	});

	it("does not fail on two equal keys, which two devices can make", () => {
		const a = orderBetween(null, null);
		expect(orderBetween(a, a)).toBe(a);
	});
});
