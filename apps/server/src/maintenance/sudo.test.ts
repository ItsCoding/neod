import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSudoPasswords } from "./sudo.js";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("sudo passwords", () => {
	test("take gives the password once and forgets it", () => {
		const s = createSudoPasswords();
		s.put("job1", "s3cret");
		expect(s.size()).toBe(1);
		expect(s.take("job1")?.toString()).toBe("s3cret");
		expect(s.take("job1")).toBeNull();
		expect(s.size()).toBe(0);
	});

	test("an unknown job has none", () => {
		expect(createSudoPasswords().take("nope")).toBeNull();
	});

	test("entries are per job", () => {
		const s = createSudoPasswords();
		s.put("a", "one");
		s.put("b", "two");
		expect(s.take("b")?.toString()).toBe("two");
		expect(s.take("a")?.toString()).toBe("one");
	});

	test("an entry nobody took is overwritten and dropped after two minutes", () => {
		const s = createSudoPasswords();
		s.put("job1", "s3cret");
		const held = s.take("job1") as Buffer;
		s.put("job2", "other");
		vi.advanceTimersByTime(119_000);
		expect(s.size()).toBe(1);
		vi.advanceTimersByTime(2_000);
		expect(s.size()).toBe(0);
		expect(s.take("job2")).toBeNull();
		// the buffer a caller was given is the caller's to overwrite
		expect(held.toString()).toBe("s3cret");
		held.fill(0);
		expect(held.every((b) => b === 0)).toBe(true);
	});

	test("the expiry overwrites the buffer it drops", () => {
		const fill = vi.spyOn(Buffer.prototype, "fill");
		const s = createSudoPasswords({ expiresMs: 10 });
		s.put("job1", "s3cret");
		vi.advanceTimersByTime(11);
		expect(s.size()).toBe(0);
		expect(fill).toHaveBeenCalledWith(0);
		fill.mockRestore();
	});

	test("a second put for the same job replaces and overwrites the first", () => {
		const s = createSudoPasswords();
		s.put("job1", "first");
		s.put("job1", "second");
		expect(s.size()).toBe(1);
		expect(s.take("job1")?.toString()).toBe("second");
	});

	test("clear overwrites and drops everything", () => {
		const s = createSudoPasswords();
		s.put("a", "one");
		s.put("b", "two");
		s.clear();
		expect(s.size()).toBe(0);
		expect(s.take("a")).toBeNull();
	});
});
