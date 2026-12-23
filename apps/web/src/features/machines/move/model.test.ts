import type { JobView, MoveCheck, OriginalView } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { machine } from "../test-fixtures";
import {
	blockedReason,
	canCancel,
	copyTime,
	duration,
	originalRows,
	originalState,
	stepNote,
} from "./model";

const check = (over: Partial<MoveCheck> = {}): MoveCheck => ({
	id: "state",
	ok: true,
	text: "The machine is off",
	fix: null,
	warning: false,
	...over,
});

const original = (over: Partial<OriginalView> = {}): OriginalView => ({
	uuid: "11111111-2222-4333-8444-555555555555",
	name: "dev-main",
	fromBox: "local",
	toBox: "box-00000b02",
	state: "kept",
	movedAt: 1,
	bytes: 10,
	volumes: [],
	canGoBack: true,
	canDelete: true,
	...over,
});

const job = (steps: [string, JobView["steps"][number]["state"]][]) =>
	({
		state: "running",
		steps: steps.map(([label, state]) => ({ label, state })),
	}) as unknown as JobView;

describe("the checks of a move", () => {
	it("the first refused check holds the button, with what to change", () => {
		expect(blockedReason([check(), check()])).toBeUndefined();
		expect(
			blockedReason([
				check(),
				check({ ok: false, text: "box-2 is offline", fix: "Wake it" }),
				check({ ok: false, text: "other", fix: "x" }),
			]),
		).toBe("box-2 is offline. Wake it");
	});

	it("says how long it takes only with a measured speed", () => {
		expect(
			copyTime({
				name: "dev-main",
				running: true,
				backup: true,
				copyBytes: 200e9,
				estimateSeconds: 1800,
				bytesPerSecond: 112e6,
			}),
		).toEqual({
			title: "dev-main will be off for about 30 minutes",
			detail:
				"200 GB to copy at 112 MB/s, measured between the boxes. Shutting down, the backup and the start come on top.",
		});
		expect(
			copyTime({
				name: "dev-main",
				running: true,
				backup: false,
				copyBytes: 1e9,
				estimateSeconds: null,
				bytesPerSecond: null,
			}),
		).toEqual({
			title: "dev-main is off until it has moved",
			detail:
				"How long that takes is not known yet: neod measures the speed between the boxes at the first move. There is 1 GB to copy.",
		});
		expect(
			copyTime({
				name: "dev-main",
				running: false,
				backup: false,
				copyBytes: 1e9,
				estimateSeconds: 20,
				bytesPerSecond: 1e9,
			}).title,
		).toBe("The copy takes about 1 minute");
	});

	it("writes a duration in words", () => {
		expect(duration(20_000)).toBe("less than a minute");
		expect(duration(61_000)).toBe("1 minute");
		expect(duration(31 * 60_000)).toBe("31 minutes");
		expect(duration(125 * 60_000)).toBe("2 hours 5 minutes");
	});
});

describe("a move that runs", () => {
	it("can be cancelled until the switch over begins", () => {
		expect(canCancel(null)).toBe(false);
		expect(canCancel(job([["Shut down", "running"]]))).toBe(true);
		expect(
			canCancel(
				job([
					["Copy the disks", "running"],
					["Switch over", "pending"],
				]),
			),
		).toBe(true);
		expect(canCancel(job([["Switch over", "running"]]))).toBe(false);
		expect(
			canCancel({ ...job([]), state: "succeeded" } as unknown as JobView),
		).toBe(false);
	});

	it("says under the running step what happens in it", () => {
		const names = { name: "dev-main", from: "nuc-1", to: "nuc-2" };
		expect(stepNote("Shut down", "running", names)).toMatch(/never forced off/);
		expect(stepNote("Switch over", "running", names)).toContain("on nuc-2");
		expect(stepNote("Shut down", "done", names)).toBeUndefined();
		expect(stepNote("Something new", "running", names)).toBeUndefined();
	});
});

describe("kept originals", () => {
	it("are rows of their own while their box does not define the machine", () => {
		const o = original();
		const moved = machine({ name: "dev-main", id: o.uuid, box: o.toBox });
		expect(originalRows([o], [moved])).toEqual([o]);
		// during the copy, and once it went back, the machine itself is listed on the first box
		const still = machine({ name: "dev-main", id: o.uuid, box: o.fromBox });
		expect(originalRows([original({ state: "copying" })], [still])).toEqual([]);
		expect(originalRows(undefined, [])).toEqual([]);
	});

	it("says what the row is", () => {
		expect(originalState(original(), "nuc-2")).toEqual({
			badge: "Moved to nuc-2",
			sub: "Original, kept off",
			text: "Original, kept switched off. It cannot be started.",
		});
		expect(
			originalState(original({ state: "going-back" }), "nuc-2").badge,
		).toBe("Going back");
		expect(originalState(original({ state: "deleting" }), "nuc-2").badge).toBe(
			"Being deleted",
		);
		expect(originalState(original({ state: "moving" }), "nuc-2")).toEqual({
			badge: "Being settled",
			sub: "Original, move unfinished",
			text: "The original of a move that is not finished.",
		});
	});
});
