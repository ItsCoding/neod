import { describe, expect, test } from "vitest";
import {
	ActivityEventInput,
	ActivityEventsInput,
	ActivityHistoryInput,
	ActivityKey,
	ActivityRow,
	ActivitySeriesInput,
} from "./activity.js";

const row = {
	kind: "container",
	key: "web-1",
	name: "web-1",
	cpuPct: 1.5,
	memBytes: 1024,
	ioReadBps: 0,
	ioWriteBps: 0,
	netRxBps: 0,
	netTxBps: 0,
};

describe("ActivityRow", () => {
	test("optional fields default to null", () => {
		const parsed = ActivityRow.parse(row);
		expect(parsed.stack).toBeNull();
		expect(parsed.usedBytes).toBeNull();
		expect(parsed.pids).toBeNull();
	});
	test("a share of the host over 100 percent or a negative rate is refused", () => {
		expect(ActivityRow.safeParse({ ...row, cpuPct: 101 }).success).toBe(false);
		expect(ActivityRow.safeParse({ ...row, netRxBps: -1 }).success).toBe(false);
	});
});

describe("ActivityKey", () => {
	test("accepts names, uuids and mount points", () => {
		for (const key of ["web-1", "neo.service", "/mnt/neo/docker", "a b"])
			expect(ActivityKey.safeParse(key).success, key).toBe(true);
	});
	test("refuses empty, control characters and long keys", () => {
		for (const key of ["", "a\nb", "a\u0000b", "x".repeat(201)])
			expect(ActivityKey.safeParse(key).success, JSON.stringify(key)).toBe(
				false,
			);
	});
});

describe("inputs", () => {
	test("history takes a known kind and range only", () => {
		expect(
			ActivityHistoryInput.safeParse({ kind: "vm", key: "x", range: "30d" })
				.success,
		).toBe(true);
		expect(
			ActivityHistoryInput.safeParse({ kind: "net", key: "x", range: "1h" })
				.success,
		).toBe(false);
		expect(
			ActivityHistoryInput.safeParse({ kind: "vm", key: "x", range: "1y" })
				.success,
		).toBe(false);
	});
	test("sparkline series are short ranges of one kind", () => {
		expect(
			ActivitySeriesInput.safeParse({ kind: "container", range: "1h" }).success,
		).toBe(true);
		expect(
			ActivitySeriesInput.safeParse({ kind: "container", range: "30d" })
				.success,
		).toBe(false);
		expect(
			ActivitySeriesInput.safeParse({ kind: "disk", range: "1h" }).success,
		).toBe(false);
	});
	test("events limit is bounded and defaults", () => {
		expect(ActivityEventsInput.parse({}).limit).toBe(50);
		expect(ActivityEventsInput.safeParse({ limit: 201 }).success).toBe(false);
		expect(ActivityEventsInput.safeParse({ limit: 0 }).success).toBe(false);
	});
});

describe("ActivityEventInput", () => {
	const ok = { at: 1, kind: "deploy", title: "Deployed web", source: "stacks" };
	test("defaults severity, detail and subject", () => {
		const parsed = ActivityEventInput.parse(ok);
		expect(parsed.severity).toBe("info");
		expect(parsed.detail).toBeNull();
		expect(parsed.subjectKey).toBeNull();
		expect(parsed.dedupeKey).toBeNull();
	});
	test("refuses an empty or long title and an unknown kind", () => {
		expect(ActivityEventInput.safeParse({ ...ok, title: "" }).success).toBe(
			false,
		);
		expect(
			ActivityEventInput.safeParse({ ...ok, title: "x".repeat(161) }).success,
		).toBe(false);
		expect(ActivityEventInput.safeParse({ ...ok, kind: "boom" }).success).toBe(
			false,
		);
	});
});
