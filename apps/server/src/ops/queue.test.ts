import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { OpQueue } from "./queue.js";

const gate = () => {
	let open = () => {};
	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { promise, open };
};

let now = 0;
const queue = (extra: Partial<ConstructorParameters<typeof OpQueue>[0]> = {}) =>
	new OpQueue({ clock: () => now, ...extra });

beforeEach(() => {
	now = 1000;
});
afterEach(() => {
	vi.useRealTimers();
});

describe("OpQueue", () => {
	test("two ops on one key run one after another", async () => {
		const q = queue();
		const order: string[] = [];
		const first = gate();
		const a = q.run("m", "a", "start", async () => {
			order.push("a:start");
			await first.promise;
			order.push("a:end");
		});
		const b = q.run("m", "b", "shutdown", async () => {
			order.push("b:start");
		});
		await new Promise((done) => setImmediate(done));
		expect(order).toEqual(["a:start"]);
		first.open();
		await Promise.all([a, b]);
		expect(order).toEqual(["a:start", "a:end", "b:start"]);
	});

	test("ops on two keys run in parallel", async () => {
		const q = queue();
		const hold = gate();
		const started: string[] = [];
		const a = q.run("one", "a", "start", async () => {
			started.push("one");
			await hold.promise;
		});
		const b = q.run("two", "b", "start", async () => {
			started.push("two");
		});
		await b;
		expect(started).toEqual(["one", "two"]);
		hold.open();
		await a;
	});

	test("the same opId runs once and both callers get the result", async () => {
		const q = queue();
		const fn = vi.fn(async () => 42);
		const [x, y] = await Promise.all([
			q.run("m", "same", "start", fn),
			q.run("m", "same", "start", async () => 99),
		]);
		expect([x, y]).toEqual([42, 42]);
		expect(fn).toHaveBeenCalledTimes(1);
		// Later, still inside the window: the earlier result again.
		now += 60_000;
		expect(await q.run("m", "same", "start", async () => 7)).toBe(42);
	});

	test("the same opId on another machine is a different call", async () => {
		const q = queue();
		const a = await q.run("one", "same", "start", async () => "one");
		const b = await q.run("two", "same", "start", async () => "two");
		expect([a, b]).toEqual(["one", "two"]);
	});

	test("an opId is forgotten after the dedupe window", async () => {
		const q = queue({ dedupeMs: 1000 });
		expect(await q.run("m", "x", "start", async () => 1)).toBe(1);
		now += 1001;
		expect(await q.run("m", "x", "start", async () => 2)).toBe(2);
	});

	test("a failed op releases the key and may be tried again with its id", async () => {
		const q = queue();
		await expect(
			q.run("m", "x", "start", async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(q.busy("m")).toBeNull();
		expect(await q.run("m", "x", "start", async () => "again")).toBe("again");
		expect(await q.run("m", "y", "start", async () => "next")).toBe("next");
	});

	test("busy reports the running op and its start", async () => {
		const q = queue();
		const hold = gate();
		const run = q.run("m", "a", "snapshot", () => hold.promise);
		await new Promise((done) => setImmediate(done));
		expect(q.busy("m")).toEqual({ op: "snapshot", since: 1000 });
		expect(q.busy("other")).toBeNull();
		hold.open();
		await run;
		expect(q.busy("m")).toBeNull();
	});

	test("says which key has something running or waiting, from the call on", async () => {
		const q = queue();
		expect(q.active()).toBeNull();
		const hold = gate();
		const first = q.run("m", "a", "start", () => hold.promise);
		const second = q.run("m", "b", "stop", async () => {});
		expect(q.active()).toBe("m");
		hold.open();
		await Promise.all([first, second]);
		await new Promise((done) => setImmediate(done));
		expect(q.active()).toBeNull();
	});

	test("onChange fires when an op starts and when it ends", async () => {
		const seen: string[] = [];
		const q = queue({
			onChange: (key) => seen.push(`${key}:${q.busy(key)?.op ?? "idle"}`),
		});
		await q.run("m", "a", "start", async () => {});
		expect(seen).toEqual(["m:start", "m:idle"]);
	});

	test("an op running over ten minutes is reported, not killed", async () => {
		vi.useFakeTimers();
		const slow: string[] = [];
		const q = queue({ onSlow: (key, op) => slow.push(`${key}:${op}`) });
		const hold = gate();
		const run = q.run("m", "a", "export", () => hold.promise);
		await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
		expect(slow).toEqual(["m:export"]);
		expect(q.busy("m")).not.toBeNull();
		hold.open();
		await run;
	});
});
