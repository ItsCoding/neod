import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DeadlineError } from "../storage/browse.js";
import { createSingleFlight } from "./flight.js";
import { ensureDirs, freeBytes, type NotesRoot } from "./storage.js";

// A hung NFS server never answers a call and the thread stays stuck. The fake here is a call that never settles.
const never = () => new Promise<never>(() => {});

afterEach(() => vi.useRealTimers());

describe("single flight", () => {
	test("a call that hangs times out, and the next ones fail at once without calling again", async () => {
		let clock = 0;
		const flight = createSingleFlight(100, () => clock);
		const fn = vi.fn(never);
		await expect(flight.run(fn)).rejects.toBeInstanceOf(DeadlineError);
		expect(flight.busy()).toBe(true);
		clock = 150;
		const started = Date.now();
		await expect(flight.run(fn)).rejects.toBeInstanceOf(DeadlineError);
		await expect(flight.run(fn)).rejects.toBeInstanceOf(DeadlineError);
		expect(Date.now() - started).toBeLessThan(50);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	test("callers inside the deadline share the answer of the one call", async () => {
		const flight = createSingleFlight(1000);
		let release: (v: number) => void = () => {};
		const fn = vi.fn(
			() =>
				new Promise<number>((resolve) => {
					release = resolve;
				}),
		);
		const a = flight.run(fn);
		const b = flight.run(fn);
		const c = flight.run(fn);
		release(7);
		expect(await Promise.all([a, b, c])).toEqual([7, 7, 7]);
		expect(fn).toHaveBeenCalledTimes(1);
		expect(flight.busy()).toBe(false);
	});

	test("when the stuck call finally comes back, the next call runs again", async () => {
		let clock = 0;
		const flight = createSingleFlight(50, () => clock);
		let release: () => void = () => {};
		const stuck = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		await expect(flight.run(stuck)).rejects.toBeInstanceOf(DeadlineError);
		clock = 100;
		release();
		await new Promise((r) => setTimeout(r, 5));
		expect(flight.busy()).toBe(false);
		const fresh = vi.fn(async () => "ok");
		expect(await flight.run(fresh)).toBe("ok");
	});

	test("a failure is passed on and does not leave the flight busy", async () => {
		const flight = createSingleFlight(100);
		await expect(
			flight.run(async () => {
				throw new Error("EIO");
			}),
		).rejects.toThrow("EIO");
		await new Promise((r) => setTimeout(r, 1));
		expect(flight.busy()).toBe(false);
	});
});

describe("the storage calls on a share that hangs", () => {
	const nas: NotesRoot = {
		kind: "nas",
		root: "/never/bound/here",
		share: "nas",
	};

	test("ensureDirs: one hung call, then UNAVAILABLE at once for everybody", async () => {
		vi.useFakeTimers();
		const work = vi.fn(never);
		const first = expect(ensureDirs(nas, work)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await vi.advanceTimersByTimeAsync(9000);
		await first;
		// five more callers (uploads, backup runs): none of them touches the file system again
		const more = await Promise.allSettled(
			Array.from({ length: 5 }, () => ensureDirs(nas, work)),
		);
		expect(more.every((r) => r.status === "rejected")).toBe(true);
		expect(work).toHaveBeenCalledTimes(1);
	});

	test("freeBytes: a hung statfs answers null and is not asked again while it hangs", async () => {
		vi.useFakeTimers();
		const ask = vi.fn(never);
		const first = freeBytes("/never/bound/here", ask);
		await vi.advanceTimersByTimeAsync(9000);
		expect(await first).toBeNull();
		expect(await freeBytes("/never/bound/here", ask)).toBeNull();
		expect(await freeBytes("/never/bound/here", ask)).toBeNull();
		expect(ask).toHaveBeenCalledTimes(1);
	});

	test("freeBytes answers from a working file system", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-notes-flight-"));
		try {
			const free = await freeBytes(dir);
			expect(free).toBeGreaterThan(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the local directory is not behind the flight (a disk cannot hang)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-notes-flight-"));
		try {
			const work = vi.fn(async () => {});
			await ensureDirs({ kind: "local", root: join(dir, "n") }, work);
			await ensureDirs({ kind: "local", root: join(dir, "n") }, work);
			expect(work).toHaveBeenCalledTimes(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
