import { describe, expect, test } from "vitest";
import { MemoryLater } from "./errors.js";
import { createNasGuard } from "./nas-guard.js";

const never = () => {
	let release = () => {};
	const task = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { task, release };
};
const took = async (run: Promise<unknown>) => {
	const since = performance.now();
	await run.catch(() => {});
	return performance.now() - since;
};

describe("the guard before the NAS", () => {
	test("10 s is the limit neod uses", () => {
		expect(createNasGuard().limitMs).toBe(10_000);
	});

	test("one operation at a time, and its own error comes through", async () => {
		const guard = createNasGuard(1000);
		const order: string[] = [];
		const step = (name: string, ms: number) =>
			guard.run(async () => {
				order.push(`${name} in`);
				await new Promise((r) => setTimeout(r, ms));
				order.push(`${name} out`);
				return name;
			});
		expect(await Promise.all([step("a", 30), step("b", 1)])).toEqual([
			"a",
			"b",
		]);
		expect(order).toEqual(["a in", "a out", "b in", "b out"]);
		await expect(
			guard.run(async () => {
				throw new Error("EROFS");
			}),
		).rejects.toThrow("EROFS");
	});

	test("after the limit it is 'later'; while the operation hangs, nothing else starts and nobody waits", async () => {
		const guard = createNasGuard(200);
		const hang = never();
		const first = guard.run(() => hang.task);
		let waiting = 0;
		const queued = guard.run(async () => void waiting++);
		await expect(first).rejects.toBeInstanceOf(MemoryLater);
		await expect(queued).rejects.toBeInstanceOf(MemoryLater);
		const next = guard.run(async () => void waiting++);
		expect(await took(next)).toBeLessThan(150);
		await expect(next).rejects.toBeInstanceOf(MemoryLater);
		expect(waiting).toBe(0);
		// once it lets go, the NAS is used again
		hang.release();
		await new Promise((resolve) => setImmediate(resolve));
		await expect(guard.run(async () => "ok")).resolves.toBe("ok");
	});
});

describe("the limit of a file operation", () => {
	const slow = () => new Promise((resolve) => setTimeout(resolve, 200, "done"));

	test("grows with the size of the file, so a large session over a slow link is not given up", async () => {
		const guard = createNasGuard(50);
		await expect(guard.run(slow, 1024 * 1024)).resolves.toBe("done");
		await expect(guard.run(slow)).rejects.toBeInstanceOf(MemoryLater);
	});

	test("is 10 s and one second per MiB", () => {
		const { limitFor } = createNasGuard();
		expect(limitFor()).toBe(10_000);
		expect(limitFor(1024 * 1024)).toBe(11_000);
		expect(limitFor(600 * 1024 * 1024)).toBe(610_000);
	});
});
