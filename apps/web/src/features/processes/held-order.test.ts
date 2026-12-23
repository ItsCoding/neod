import type { ProcessUse } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { proc } from "./fixtures";
import { holdOrder, type Shown } from "./held-order";
import { buildRows, type ViewOptions } from "./order";

const view: ViewOptions = {
	query: "",
	filter: "all",
	order: { key: "read", dir: "desc" },
	group: false,
};
const p = (pid: number, name: string, readBps: number, stack?: string) =>
	proc({
		pid,
		name,
		readBps,
		...(stack
			? { app: { kind: "stack" as const, name: stack, service: name } }
			: {}),
	});

const next = (
	previous: Shown[] | null,
	processes: ProcessUse[],
	over: Partial<ViewOptions> = {},
) => {
	const { rows, all } = buildRows(processes, { ...view, ...over });
	return holdOrder(previous, rows, all);
};
const seen = (shown: Shown[]): string[] =>
	shown.map((s) => `${s.row.name} ${s.row.readBps}${s.ended ? " ended" : ""}`);

describe("holdOrder", () => {
	const first = next(null, [p(1, "a", 3000), p(2, "b", 2000)]);

	it("is the sorted list while nothing holds it", () => {
		expect(seen(first)).toEqual(["a 3000", "b 2000"]);
		expect(seen(next(null, [p(1, "a", 1000), p(2, "b", 2000)]))).toEqual([
			"b 2000",
			"a 1000",
		]);
	});

	it("keeps the places while held, with the values going on: one overtakes the other", () => {
		expect(seen(next(first, [p(1, "a", 1000), p(2, "b", 9000)]))).toEqual([
			"a 1000",
			"b 9000",
		]);
	});

	it("puts a new process at the bottom", () => {
		expect(
			seen(next(first, [p(1, "a", 1), p(2, "b", 1), p(3, "c", 9000)])),
		).toEqual(["a 1", "b 1", "c 9000"]);
	});

	it("keeps an ended one where it was, marked", () => {
		const held = next(first, [p(2, "b", 2000)]);
		expect(seen(held)).toEqual(["a 3000 ended", "b 2000"]);
		// and it stays while held
		expect(seen(next(held, [p(2, "b", 2500)]))).toEqual([
			"a 3000 ended",
			"b 2500",
		]);
	});

	it("takes a new process with an old number as another one", () => {
		const again = { ...p(1, "a", 500), startTime: 999 };
		expect(seen(next(first, [again, p(2, "b", 2000)]))).toEqual([
			"a 3000 ended",
			"b 2000",
			"a 500",
		]);
	});

	it("keeps a row that no longer passes the filter, with what it has now, not as ended", () => {
		const before = next(null, [p(1, "a", 3000), p(2, "b", 2000)], {
			filter: "rw",
		});
		expect(
			seen(next(before, [p(1, "a", 0), p(2, "b", 2000)], { filter: "rw" })),
		).toEqual(["a 0", "b 2000"]);
	});

	it("orders again when it is let go, without the ended ones", () => {
		next(first, [p(2, "b", 2000), p(3, "c", 9000)]);
		expect(seen(next(null, [p(2, "b", 2000), p(3, "c", 9000)]))).toEqual([
			"c 9000",
			"b 2000",
		]);
	});

	it("holds the apps and the processes inside them", () => {
		const groups = next(
			null,
			[p(1, "a", 3000, "one"), p(2, "b", 2000, "one"), p(3, "c", 100, "two")],
			{ group: true },
		);
		const held = next(
			groups,
			[p(1, "a", 1000, "one"), p(4, "d", 8000, "one"), p(3, "c", 9000, "two")],
			{ group: true },
		);
		expect(held.map((s) => s.row.name)).toEqual(["one", "two"]);
		expect(seen(held[0]?.children ?? [])).toEqual([
			"a 1000",
			"b 2000 ended",
			"d 8000",
		]);
	});

	it("marks a whole app that is gone, with its processes", () => {
		const groups = next(null, [p(1, "a", 3000, "one")], { group: true });
		const held = next(groups, [p(3, "c", 1, "two")], { group: true });
		expect(seen(held)).toEqual(["one 3000 ended", "two 1"]);
		expect(seen(held[0]?.children ?? [])).toEqual(["a 3000 ended"]);
	});
});
