import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { driver, turns, until } from "../../test/hang.js";
import { browseShare, DeadlineError, onShare, withinOrLate } from "./browse.js";

// The folder listing of a hung share: `opendir` answers after the deadline. The mock plays that server for one call. The
// deadlines are fake timers: they pass when a test says so, not when the machine is slow.
const hooks = vi.hoisted(() => ({
	opendir: null as null | ((...args: unknown[]) => Promise<unknown>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...real,
		opendir: (...args: unknown[]) =>
			hooks.opendir
				? hooks.opendir(...args)
				: (real.opendir as (...a: unknown[]) => Promise<unknown>)(...args),
	};
});

const DEADLINE_MS = 5000;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	unhandled.length = 0;
	process.on("unhandledRejection", onUnhandled);
});
afterEach(() => {
	process.off("unhandledRejection", onUnhandled);
	hooks.opendir = null;
	vi.useRealTimers();
});
/** The deadline passes for the calls that wait now. */
const pass = () => vi.advanceTimersByTimeAsync(DEADLINE_MS + 1);

describe("withinOrLate", () => {
	test("an answer in time is returned and `late` is never called", async () => {
		const late = vi.fn();
		await expect(
			withinOrLate(Promise.resolve(7), DEADLINE_MS, late),
		).resolves.toBe(7);
		await pass();
		await turns();
		expect(late).not.toHaveBeenCalled();
	});

	test("an answer after the deadline: DeadlineError for the caller, the value for `late`, at once", async () => {
		let answer: (value: string) => void = () => {};
		const call = new Promise<string>((resolve) => {
			answer = resolve;
		});
		const late = vi.fn();
		const caller = expect(
			withinOrLate(call, DEADLINE_MS, late),
		).rejects.toBeInstanceOf(DeadlineError);
		await pass();
		await caller;
		expect(late).not.toHaveBeenCalled();
		answer("handle");
		// called by the reaction to the answer itself, not a tick later
		await Promise.resolve();
		expect(late).toHaveBeenCalledExactlyOnceWith("handle");
	});

	test("an error after the deadline, and a `late` that throws or rejects, are no unhandled rejection", async () => {
		const held = <T>() => {
			let settle: { resolve: (v: T) => void; reject: (e: Error) => void } = {
				resolve: () => {},
				reject: () => {},
			};
			const promise = new Promise<T>((resolve, reject) => {
				settle = { resolve, reject };
			});
			return { promise, ...settle };
		};
		const failing = held<string>();
		const throwing = held<string>();
		const rejecting = held<string>();
		const callers = [
			expect(
				withinOrLate(failing.promise, DEADLINE_MS, vi.fn()),
			).rejects.toBeInstanceOf(DeadlineError),
			expect(
				withinOrLate(throwing.promise, DEADLINE_MS, () => {
					throw new Error("close failed");
				}),
			).rejects.toBeInstanceOf(DeadlineError),
			expect(
				withinOrLate(rejecting.promise, DEADLINE_MS, () =>
					Promise.reject(new Error("close failed")),
				),
			).rejects.toBeInstanceOf(DeadlineError),
		];
		await pass();
		await Promise.all(callers);
		failing.reject(new Error("input/output error"));
		throwing.resolve("a");
		rejecting.resolve("b");
		await turns();
		expect(unhandled).toEqual([]);
	});
});

describe("a folder that arrives after its deadline", () => {
	test("onShare hands it to `late` and tells the caller the share is not answering", async () => {
		let answer: (value: string) => void = () => {};
		const call = new Promise<string>((resolve) => {
			answer = resolve;
		});
		const late = vi.fn();
		const caller = expect(
			onShare("nas", call, DEADLINE_MS, late),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await pass();
		await caller;
		answer("dir");
		await Promise.resolve();
		expect(late).toHaveBeenCalledWith("dir");
	});

	test("browseShare closes a directory handle that comes after the deadline", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-browse-"));
		try {
			mkdirSync(join(dir, "nas", "isos"), { recursive: true });
			const closed = vi.fn(async () => {});
			let asked = 0;
			let answer: (value: unknown) => void = () => {};
			hooks.opendir = () => {
				asked++;
				return new Promise((resolve) => {
					answer = resolve;
				});
			};
			// the real calls before `opendir` (realpath) finish on their own; the deadline passes only once `opendir` hangs
			await driver(
				() => asked,
				DEADLINE_MS,
			)(
				expect(
					browseShare(dir, "nas", "isos", DEADLINE_MS),
				).rejects.toMatchObject({ code: "UNAVAILABLE" }),
			);
			answer({ close: closed });
			await until(() => closed.mock.calls.length === 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
