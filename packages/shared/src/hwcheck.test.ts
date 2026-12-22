import { describe, expect, test } from "vitest";
import { AGENT_HELPER_OPS, AGENT_MAX_LINE_BYTES, AGENT_OPS } from "./boxes.js";
import { HELPER_OPS } from "./helper.js";
import {
	HW_SIZES,
	HWCHECK_LINE_WORST_BYTES,
	HwCheckInput,
	HwcheckStartArgs,
	hwDiskTestBytes,
	hwEstimateMinutes,
	hwMemoryTestBytes,
	hwMissingFor,
	hwOverallVerdict,
	hwStrictWorst,
} from "./hwcheck.js";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

describe("hwDiskTestBytes", () => {
	test("quick writes 10 GiB when there is room, and leaves a tenth or 5 GiB free", () => {
		expect(hwDiskTestBytes("quick", 500 * GiB)).toBe(10 * GiB);
		// 20 GiB free: reserve 5 GiB, so 15 GiB would be left; capped at 10 GiB
		expect(hwDiskTestBytes("quick", 20 * GiB)).toBe(10 * GiB);
		// 12 GiB free: reserve 5 GiB -> 7 GiB
		expect(hwDiskTestBytes("quick", 12 * GiB)).toBe(7 * GiB);
		// 6 GiB free: 1 GiB is the least that is worth a test
		expect(hwDiskTestBytes("quick", 6 * GiB)).toBe(1 * GiB);
		expect(hwDiskTestBytes("quick", 5 * GiB)).toBe(0);
	});
	test("full leaves a tenth of the free space and at least 20 GiB", () => {
		expect(hwDiskTestBytes("full", 1000 * GiB)).toBe(900 * GiB);
		expect(hwDiskTestBytes("full", 100 * GiB)).toBe(80 * GiB);
		expect(hwDiskTestBytes("full", 30 * GiB)).toBe(10 * GiB);
		expect(hwDiskTestBytes("full", 20 * GiB)).toBe(0);
		expect(hwDiskTestBytes("full", 0)).toBe(0);
	});
	test("rounds down to whole MiB", () => {
		expect(hwDiskTestBytes("full", 100 * GiB + 12345) % MiB).toBe(0);
	});
});

describe("hwMemoryTestBytes", () => {
	test("leaves 2 GiB or a fifth of the free memory, whichever is more", () => {
		expect(hwMemoryTestBytes(8 * GiB)).toBe(6 * GiB);
		expect(hwMemoryTestBytes(30 * GiB)).toBe(24 * GiB);
		expect(hwMemoryTestBytes(2 * GiB + 100 * MiB)).toBe(0);
		expect(hwMemoryTestBytes(2 * GiB + 300 * MiB)).toBe(300 * MiB);
		expect(hwMemoryTestBytes(0)).toBe(0);
	});
	test("a test below the minimum is not made", () => {
		expect(hwMemoryTestBytes(2 * GiB + HW_SIZES.memoryMinBytes - MiB)).toBe(0);
	});
});

describe("hwEstimateMinutes", () => {
	test("is at least a minute and grows with what is tested", () => {
		const small = hwEstimateMinutes({
			parts: ["network"],
			memoryBytes: 0,
			diskBytes: 0,
		});
		expect(small).toBe(1);
		const big = hwEstimateMinutes({
			parts: ["memory", "disk", "cpu", "network"],
			memoryBytes: 24 * GiB,
			diskBytes: 100 * GiB,
		});
		expect(big).toBeGreaterThan(60);
	});
});

describe("hwMissingFor", () => {
	test("names only the packages the chosen parts need", () => {
		expect(hwMissingFor(["cpu"], ["fio", "sysbench"])).toEqual(["sysbench"]);
		expect(
			hwMissingFor(["disk", "network"], ["fio", "smartmontools", "memtester"]),
		).toEqual(["fio", "smartmontools"]);
		expect(hwMissingFor(["network"], ["fio"])).toEqual([]);
	});
});

describe("hwOverallVerdict", () => {
	const part = (verdict: "good" | "warning" | "bad" | "unknown") =>
		({ verdict }) as never;
	test("the worst one counts: bad, then warning, then unknown, and good only when every part is good", () => {
		expect(hwOverallVerdict({})).toBe("unknown");
		expect(hwOverallVerdict({ memory: part("good"), cpu: part("good") })).toBe(
			"good",
		);
		expect(
			hwOverallVerdict({ memory: part("good"), cpu: part("warning") }),
		).toBe("warning");
		expect(
			hwOverallVerdict({ memory: part("warning"), disk: part("bad") }),
		).toBe("bad");
		expect(hwOverallVerdict({ cpu: part("unknown") })).toBe("unknown");
	});
	test("a part that is unknown is never hidden by good parts", () => {
		expect(
			hwOverallVerdict({ cpu: part("unknown"), memory: part("good") }),
		).toBe("unknown");
		// a real problem still shows as the problem
		expect(
			hwOverallVerdict({ cpu: part("unknown"), memory: part("warning") }),
		).toBe("warning");
		expect(
			hwOverallVerdict({ cpu: part("unknown"), memory: part("bad") }),
		).toBe("bad");
	});
	test("a part that was asked for and has no result is unknown", () => {
		const result = { memory: part("good"), cpu: part("good") };
		expect(hwOverallVerdict(result, ["memory", "cpu"])).toBe("good");
		expect(hwOverallVerdict(result, ["memory", "cpu", "disk"])).toBe("unknown");
		expect(hwOverallVerdict({ memory: part("bad") }, ["memory", "disk"])).toBe(
			"bad",
		);
	});
});

describe("the size of a report", () => {
	test("the worst case of a report or a SMART reading fits one line of the agent session", () => {
		expect(HWCHECK_LINE_WORST_BYTES).toBeLessThan(AGENT_MAX_LINE_BYTES);
	});
});

describe("inputs", () => {
	test("parts are non-empty and unique", () => {
		const base = { box: "local", disk: "quick" };
		expect(HwCheckInput.safeParse({ ...base, parts: ["cpu"] }).success).toBe(
			true,
		);
		expect(HwCheckInput.safeParse({ ...base, parts: [] }).success).toBe(false);
		expect(
			HwCheckInput.safeParse({ ...base, parts: ["cpu", "cpu"] }).success,
		).toBe(false);
		expect(HwCheckInput.safeParse({ ...base, parts: ["gpu"] }).success).toBe(
			false,
		);
		expect(
			HwCheckInput.safeParse({ ...base, box: "x", parts: ["cpu"] }).success,
		).toBe(false);
	});
	test("the helper start takes no network part and no free text", () => {
		const ok = {
			run: "0123456789abcdef",
			parts: ["disk"],
			disk: "full",
			install: false,
		};
		expect(HwcheckStartArgs.safeParse(ok).success).toBe(true);
		expect(
			HwcheckStartArgs.safeParse({ ...ok, parts: ["network"] }).success,
		).toBe(false);
		expect(
			HwcheckStartArgs.safeParse({ ...ok, run: "../../etc" }).success,
		).toBe(false);
		expect(
			HwcheckStartArgs.safeParse({ ...ok, extra: "rm -rf /" }).success,
		).toBe(false);
	});
});

describe("the operations", () => {
	test("the helper operations of the check may be called from box 1, and nothing else is added", () => {
		for (const op of [
			"hwcheck.start",
			"hwcheck.status",
			"hwcheck.cancel",
			"smart.read",
		]) {
			expect(AGENT_HELPER_OPS).toContain(op);
			expect(Object.hasOwn(HELPER_OPS, op)).toBe(true);
		}
	});
	test("the net test operations are streams and not core", () => {
		for (const op of ["net.sink", "net.source"] as const) {
			expect(AGENT_OPS[op].mode).toBe("stream");
			expect("core" in AGENT_OPS[op]).toBe(false);
		}
	});
});

describe("hwStrictWorst", () => {
	test("bad, then warning, then unknown; good only with nothing else, and nothing at all is unknown", () => {
		expect(hwStrictWorst([])).toBe("unknown");
		expect(hwStrictWorst(["good", "good"])).toBe("good");
		expect(hwStrictWorst(["good", "unknown"])).toBe("unknown");
		expect(hwStrictWorst(["unknown", "warning", "good"])).toBe("warning");
		expect(hwStrictWorst(["warning", "bad", "unknown"])).toBe("bad");
	});
});
