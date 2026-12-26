import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { allowedMore } from "@/lib/allowed-more";
import { trpcError } from "@/test/errors";
import { logLine } from "./test-fixtures";
import { MAX_LINES, mergeLines, useLogStream } from "./useLogStream";

const stream = vi.hoisted(() => ({ subscribe: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: { docker: { logs: { stream } } },
}));

describe("a log stream the access policy refused", () => {
	it("is opened again once this network may do more, and not for another failure", () => {
		let fail: (error: unknown) => void = () => {};
		stream.subscribe.mockImplementation((_input, handlers) => {
			fail = handlers.onError;
			return { unsubscribe: () => {} };
		});
		renderHook(() => useLogStream({ stack: "web" as never }));
		act(() => fail(new Error("lost")));
		act(() => allowedMore());
		expect(stream.subscribe).toHaveBeenCalledTimes(1);
		act(() => fail(trpcError("Docker is closed here", "FORBIDDEN")));
		act(() => allowedMore());
		expect(stream.subscribe).toHaveBeenCalledTimes(2);
	});
});

describe("mergeLines", () => {
	it("appends new lines and drops the ones seen before", () => {
		const a = [logLine({ seq: 1 }), logLine({ seq: 2 })];
		const merged = mergeLines(a, [logLine({ seq: 2 }), logLine({ seq: 3 })]);
		expect(merged.map((l) => l.seq)).toEqual([1, 2, 3]);
	});

	it("returns the same array when nothing is new", () => {
		const a = [logLine({ seq: 1 })];
		expect(mergeLines(a, [logLine({ seq: 1 })])).toBe(a);
		expect(mergeLines(a, [])).toBe(a);
	});

	it("keeps time order across containers", () => {
		const web = [logLine({ seq: 1, at: 1000 }), logLine({ seq: 2, at: 3000 })];
		const db = [
			logLine({ seq: 1, at: 2000, container: "db-1", service: "db" }),
		];
		expect(mergeLines(web, db).map((l) => l.at)).toEqual([1000, 2000, 3000]);
	});

	it("keeps only the newest lines", () => {
		const many = Array.from({ length: MAX_LINES + 10 }, (_, i) =>
			logLine({ seq: i, at: i }),
		);
		const merged = mergeLines([], many);
		expect(merged).toHaveLength(MAX_LINES);
		expect(merged[0]?.seq).toBe(10);
	});
});
