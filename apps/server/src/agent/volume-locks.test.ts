import { describe, expect, test } from "vitest";
import { memoryLocks } from "./volume-locks.js";

describe("the volume locks", () => {
	test("a volume that is held makes the next one wait, then turns it away", async () => {
		const locks = memoryLocks({ waitMs: 60, pollMs: 5 });
		let release = (): void => {};
		const held = locks.hold(
			["neo-vms/a"],
			() => new Promise<void>((done) => (release = done)),
		);
		await expect(
			locks.hold(["neo-vms/a"], async () => 1),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		// another volume is free
		expect(await locks.hold(["neo-vms/b"], async () => 2)).toBe(2);
		release();
		await held;
		expect(await locks.hold(["neo-vms/a"], async () => 3)).toBe(3);
	});

	test("a waiting call gets the volume as soon as it is let go", async () => {
		const locks = memoryLocks({ waitMs: 2000, pollMs: 5 });
		const order: string[] = [];
		const first = locks.hold(["neo-vms/a"], async () => {
			order.push("first in");
			await new Promise((done) => setTimeout(done, 40));
			order.push("first out");
		});
		await new Promise((done) => setTimeout(done, 5));
		const second = locks.hold(["neo-vms/a"], async () => {
			order.push("second in");
		});
		await Promise.all([first, second]);
		expect(order).toEqual(["first in", "first out", "second in"]);
	});

	test("a failing job lets go, and two calls that need the same two volumes do not wait for each other", async () => {
		const locks = memoryLocks({ waitMs: 2000, pollMs: 5 });
		await expect(
			locks.hold(["neo-vms/a"], async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(await locks.hold(["neo-vms/a"], async () => "free again")).toBe(
			"free again",
		);
		const done = await Promise.all([
			locks.hold(["neo-vms/a", "neo-vms/b"], async () => "x"),
			locks.hold(["neo-vms/b", "neo-vms/a"], async () => "y"),
		]);
		expect(done).toEqual(["x", "y"]);
	});

	test("a key given twice is taken once", async () => {
		const locks = memoryLocks({ waitMs: 50, pollMs: 5 });
		expect(await locks.hold(["neo-vms/a", "neo-vms/a"], async () => "ok")).toBe(
			"ok",
		);
	});
});
