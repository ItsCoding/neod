import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	countsAsOpening,
	cutWhenIdle,
	fetchDestAllowed,
	PreviewSlots,
	parseRange,
	previewPolicy,
} from "./preview.js";

describe("parseRange", () => {
	test.each([
		["bytes=0-1", { start: 0, end: 1 }],
		["bytes=5-", { start: 5, end: null }],
		["bytes=-20", { last: 20 }],
	])("%s", (header, range) => {
		expect(parseRange(header)).toEqual(range);
	});

	test.each([
		undefined,
		"",
		"bytes=abc",
		"bytes=5-2",
		"bytes=0-1,4-5",
		"items=0-1",
		"bytes=-",
		"bytes=1234567890123456-",
		"bytes=1e3-",
		"bytes= 0-1",
	])("%s is ignored", (header) => {
		expect(parseRange(header)).toBeNull();
	});
});

describe("fetchDestAllowed", () => {
	test.each([
		["image", "image", true],
		["image", "document", false],
		["image", "empty", false],
		["video", undefined, true],
		["video", "video", true],
		["audio", "audio", true],
		["audio", "video", false],
		["pdf", "document", true],
		["pdf", "empty", true],
		["pdf", "iframe", false],
		["pdf", "image", false],
	] as const)("%s asked for as %s: %s", (kind, dest, allowed) => {
		expect(fetchDestAllowed(kind, dest)).toBe(allowed);
	});
});

test("only a PDF goes without the sandbox, and it cannot be framed", () => {
	expect(previewPolicy("pdf")).toBe(
		"default-src 'none'; frame-ancestors 'none'",
	);
	for (const kind of ["image", "video", "audio"] as const) {
		expect(previewPolicy(kind)).toBe("default-src 'none'; sandbox");
	}
});

test("an opening starts at byte 0 and asks for more than a probe", () => {
	expect(countsAsOpening(null)).toBe(true);
	expect(countsAsOpening({ start: 0, end: 1 })).toBe(false);
	expect(countsAsOpening({ start: 0, end: 2 })).toBe(true);
	expect(countsAsOpening({ start: 0, end: null })).toBe(true);
	expect(countsAsOpening({ start: 5, end: null })).toBe(false);
	expect(countsAsOpening({ last: 10 })).toBe(false);
});

describe("PreviewSlots", () => {
	/** A place whose stream has not started: there is nothing to end yet. */
	const starting = (slots: PreviewSlots, session: string) => {
		const slot = slots.take(session);
		if (!slot) throw new Error("refused");
		return slot;
	};
	const taken = (slots: PreviewSlots, session: string) => {
		const stop = vi.fn();
		const slot = starting(slots, session);
		slot.setStop(stop);
		return { slot, stop };
	};

	test("a full session loses its oldest slot; other sessions are counted on their own", () => {
		const slots = new PreviewSlots(2);
		const first = taken(slots, "s1");
		const second = taken(slots, "s1");
		const other = taken(slots, "s2");
		const third = taken(slots, "s1");
		expect(first.stop).toHaveBeenCalledTimes(1);
		expect(second.stop).not.toHaveBeenCalled();
		expect(third.stop).not.toHaveBeenCalled();
		expect(other.stop).not.toHaveBeenCalled();
		expect(slots.active("s1")).toBe(2);
		expect(slots.active("s2")).toBe(1);
		// the stopped one gives nothing back a second time
		first.slot.release();
		expect(slots.active("s1")).toBe(2);
	});

	test("release frees one slot, however often it is called", () => {
		const slots = new PreviewSlots(2);
		const first = taken(slots, "s1");
		taken(slots, "s1");
		first.slot.release();
		first.slot.release();
		expect(slots.active("s1")).toBe(1);
		expect(first.stop).not.toHaveBeenCalled();
	});

	test("all sessions together have a limit, and the oldest stream makes room", () => {
		const slots = new PreviewSlots(8, 3);
		const first = taken(slots, "s1");
		const second = taken(slots, "s2");
		const third = taken(slots, "s3");
		taken(slots, "s4");
		expect(first.stop).toHaveBeenCalledTimes(1);
		expect(second.stop).not.toHaveBeenCalled();
		expect(third.stop).not.toHaveBeenCalled();
		expect(slots.active("s1")).toBe(0);
	});

	test("streams that are still starting count, and cannot be ended: the next one is refused", () => {
		const slots = new PreviewSlots(8, 2);
		const early = starting(slots, "s1");
		starting(slots, "s2");
		expect(slots.take("s3")).toBeNull();
		expect(slots.active("s3")).toBe(0);
		const stop = vi.fn();
		early.setStop(stop);
		expect(slots.take("s3")).not.toBeNull();
		expect(stop).toHaveBeenCalledTimes(1);
	});

	test("the oldest that has started is ended, past one that is still starting", () => {
		const slots = new PreviewSlots(2);
		starting(slots, "s1");
		const second = taken(slots, "s1");
		expect(slots.take("s1")).not.toBeNull();
		expect(second.stop).toHaveBeenCalledTimes(1);
		expect(slots.active("s1")).toBe(2);
		expect(slots.take("s1")).toBeNull();
	});

	test("a full session makes room among its own, not by ending another's", () => {
		const slots = new PreviewSlots(1, 2);
		const other = taken(slots, "s2");
		const own = taken(slots, "s1");
		expect(slots.take("s1")).not.toBeNull();
		expect(own.stop).toHaveBeenCalledTimes(1);
		expect(other.stop).not.toHaveBeenCalled();
	});
});

describe("cutWhenIdle", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});
	const open = (ms = 1000) => {
		const source = new PassThrough();
		const cut = vi.fn();
		const body = cutWhenIdle(source, ms, cut);
		return { source, body, cut };
	};

	test("cuts a stream that passes nothing on for the time", async () => {
		const { cut } = open();
		await vi.advanceTimersByTimeAsync(999);
		expect(cut).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(cut).toHaveBeenCalledTimes(1);
	});

	test("every chunk starts the time again, and the end stops it", async () => {
		const { source, body, cut } = open();
		const got: string[] = [];
		body.on("data", (chunk: Buffer) => got.push(chunk.toString()));
		for (const chunk of ["a", "b", "c"]) {
			await vi.advanceTimersByTimeAsync(800);
			source.write(chunk);
		}
		source.end();
		await vi.advanceTimersByTimeAsync(5000);
		expect(got.join("")).toBe("abc");
		expect(cut).not.toHaveBeenCalled();
	});

	test("a stream that is destroyed is not cut afterwards", async () => {
		const { source, cut } = open();
		source.destroy();
		await vi.advanceTimersByTimeAsync(5000);
		expect(cut).not.toHaveBeenCalled();
	});
});
