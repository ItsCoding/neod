import type { DriveList, SystemMoveInfo } from "@neo/shared";
import { describe, expect, test, vi } from "vitest";
import {
	checkEraseInput,
	erasePlan,
	SystemMoveWatch,
	systemMoveAttention,
} from "./system-move.js";

const info = (over: Partial<SystemMoveInfo> = {}): SystemMoveInfo => ({
	role: "target",
	state: "kept",
	mode: "encrypted",
	keepUntil: Date.UTC(2026, 11, 28),
	oldDriveId: "old-id",
	newDriveId: "new-id",
	canErase: false,
	broken: false,
	method: null,
	...over,
});
const list = (systemMove?: SystemMoveInfo): DriveList => ({
	drives: [],
	at: 1,
	...(systemMove ? { systemMove } : {}),
});

describe("systemMoveAttention", () => {
	test("nothing without a record, while the old disk is the way back, or after the erase", () => {
		expect(systemMoveAttention(null)).toEqual([]);
		expect(systemMoveAttention(list())).toEqual([]);
		expect(systemMoveAttention(list(info()))).toEqual([]);
		expect(
			systemMoveAttention(list(info({ role: "source", state: "copied" }))),
		).toEqual([]);
		expect(
			systemMoveAttention(
				list(info({ state: "erased", canErase: false, method: "zero-fill" })),
			),
		).toEqual([]);
	});

	test("a trial that is not finished asks to finish the move", () => {
		const items = systemMoveAttention(
			list(info({ state: "trial", keepUntil: null })),
		);
		expect(items).toMatchObject([
			{
				id: "system-move-finish",
				level: "warn",
				title: "Finish the move to the new system disk",
			},
		]);
		expect(items[0]?.detail).toMatch(/sudo move\.sh finish/);
	});

	test("an old disk that may go says so, with the date the way back ended", () => {
		const items = systemMoveAttention(list(info({ canErase: true })));
		expect(items).toMatchObject([
			{
				id: "system-move-erase",
				level: "warn",
				title: "The old system disk can be erased",
				href: "/disk",
			},
		]);
		expect(items[0]?.detail).toMatch(/on 2026-12-28/);
		expect(
			systemMoveAttention(list(info({ canErase: true })), {
				date: "mdy",
				time: "auto",
			})[0]?.detail,
		).toMatch(/on Dec 28, 2026/);
	});

	test("a record that cannot be read is an error, and nothing else is said", () => {
		const items = systemMoveAttention(
			list(
				info({
					broken: true,
					role: null,
					state: null,
					mode: null,
					canErase: true,
				}),
			),
		);
		expect(items).toMatchObject([{ id: "system-move-broken", level: "error" }]);
		expect(items).toHaveLength(1);
	});
});

describe("SystemMoveWatch", () => {
	const helperOf = (answers: (DriveList | Error)[]) => {
		let i = 0;
		return {
			call: vi.fn(async () => {
				const a = answers[Math.min(i, answers.length - 1)];
				i += 1;
				if (a instanceof Error) throw a;
				return a;
			}),
		};
	};

	test("reads the drives and keeps the items; a failure keeps what was known and is reported", async () => {
		const helper = helperOf([
			list(info({ canErase: true })),
			new Error("helper down"),
		]);
		const onError = vi.fn();
		const watch = new SystemMoveWatch({ helper: helper as never, onError });
		expect(watch.attention()).toEqual([]);
		await watch.refresh();
		expect(watch.attention().map((i) => i.id)).toEqual(["system-move-erase"]);
		await watch.refresh();
		expect(watch.attention().map((i) => i.id)).toEqual(["system-move-erase"]);
		expect(onError).toHaveBeenCalledTimes(1);
	});

	// review m7: reading the drives wakes a sleeping disk on a host with LVM
	test("without a record of a move the drives are never read", async () => {
		const helper = helperOf([list(info({ canErase: true }))]);
		let record = false;
		const watch = new SystemMoveWatch({
			helper: helper as never,
			onError: () => {},
			hasRecord: () => record,
		});
		await watch.refresh();
		expect(helper.call).not.toHaveBeenCalled();
		record = true;
		await watch.refresh();
		expect(watch.attention().map((i) => i.id)).toEqual(["system-move-erase"]);
		record = false;
		await watch.refresh();
		expect(watch.attention()).toEqual([]);
		expect(helper.call).toHaveBeenCalledTimes(1);
	});

	test("start reads at once and then on the interval; stop ends it", async () => {
		vi.useFakeTimers();
		try {
			const helper = helperOf([list()]);
			const watch = new SystemMoveWatch({
				helper: helper as never,
				onError: () => {},
				refreshMs: 1000,
			});
			watch.start();
			await vi.advanceTimersByTimeAsync(0);
			expect(helper.call).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(2500);
			expect(helper.call.mock.calls.length).toBeGreaterThanOrEqual(3);
			watch.stop();
			const n = helper.call.mock.calls.length;
			await vi.advanceTimersByTimeAsync(5000);
			expect(helper.call.mock.calls.length).toBe(n);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("erasePlan and checkEraseInput", () => {
	test("an answer that is no plan is refused", async () => {
		const helper = { call: async () => ({ methods: [] }) };
		await expect(
			erasePlan(helper as never, {
				driveId: "old-id",
				serial: "S",
				tableId: "T",
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("the typed name is checked against a fresh list", async () => {
		const helper = {
			call: async () => ({
				drives: [],
				at: 1,
			}),
		};
		await expect(
			checkEraseInput(helper as never, {
				driveId: "old-id",
				serial: "S",
				tableId: "T",
				expect: "0".repeat(32),
				confirm: "sda",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});
