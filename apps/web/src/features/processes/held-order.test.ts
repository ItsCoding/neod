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

/** Every id on the screen, the processes inside the apps too. */
const ids = (shown: Shown[]): string[] =>
	shown.flatMap((s) => [s.row.id, ...ids(s.children)]);

/** As the server sends a process it has not described yet. */
const unnamed = (pid: number) =>
	proc({ pid, name: "sh", command: "", user: "" });

describe("holdOrder, rows that change places", () => {
	const grouped = { group: true };

	it("shows a process once when it is folded into its app while held", () => {
		const first = next(null, [p(1, "a", 3000, "one")], grouped);
		const appeared = next(first, [p(1, "a", 3000, "one"), unnamed(9)], grouped);
		expect(seen(appeared)).toEqual(["one 3000", "sh 0"]);
		const described = next(
			appeared,
			[p(1, "a", 3000, "one"), p(9, "sh", 0, "one")],
			grouped,
		);
		expect(seen(described)).toEqual(["one 3000"]);
		expect(seen(described[0]?.children ?? [])).toEqual(["a 3000", "sh 0"]);
		expect(new Set(ids(described)).size).toBe(ids(described).length);
	});

	it("does not call processes ended when their app gets its name late", () => {
		const container = (pid: number, name: string) =>
			proc({
				pid,
				name,
				readBps: 1000,
				app: { kind: "container", name: "f00dfeed", service: null },
			});
		const before = next(null, [container(1, "a"), container(2, "b")], grouped);
		const after = next(
			before,
			[p(1, "a", 1000, "one"), p(2, "b", 1000, "one")],
			grouped,
		);
		expect(seen(after)).toEqual(["one 2000"]);
		expect(seen(after[0]?.children ?? [])).toEqual(["a 1000", "b 1000"]);
		expect(new Set(ids(after)).size).toBe(ids(after).length);
	});

	it("keeps what really ended of an app that got another name", () => {
		const old = { kind: "container" as const, name: "f00d", service: null };
		const before = next(
			null,
			[
				proc({ pid: 1, name: "a", readBps: 2000, app: old }),
				proc({ pid: 2, name: "b", readBps: 1000, app: old }),
			],
			grouped,
		);
		const after = next(before, [p(1, "a", 2000, "one")], grouped);
		expect(seen(after)).toEqual(["f00d 3000 ended", "one 2000"]);
		expect(seen(after[0]?.children ?? [])).toEqual(["b 1000 ended"]);
		expect(new Set(ids(after)).size).toBe(ids(after).length);
	});
});

describe("holdOrder, a running row whose app the filter does not list", () => {
	const writing = { group: true, filter: "rw" as const };
	const quiet = p(1, "a", 0, "one");

	it("stays where it was, and is not marked as ended", () => {
		const first = next(
			null,
			[
				quiet,
				proc({ pid: 9, name: "sh", readBps: 5000, command: "", user: "" }),
			],
			writing,
		);
		expect(seen(first)).toEqual(["sh 5000"]);
		const described = next(first, [quiet, p(9, "sh", 0, "one")], writing);
		expect(seen(described)).toEqual(["sh 0"]);
		// and is shown in its app only, once that one is listed
		const busy = next(
			described,
			[p(1, "a", 9000, "one"), p(9, "sh", 0, "one")],
			writing,
		);
		expect(seen(busy)).toEqual(["one 9000"]);
		expect(new Set(ids(busy)).size).toBe(ids(busy).length);
	});
});

describe("holdOrder, a long hold", () => {
	it("drops what came and ended while held, so the list does not grow", () => {
		let shown = next(null, [p(1, "a", 3000), p(2, "b", 2000)]);
		for (let pid = 10; pid < 60; pid++)
			shown = next(shown, [p(1, "a", 3000), p(2, "b", 2000), p(pid, "sh", 0)]);
		expect(seen(shown)).toEqual(["a 3000", "b 2000", "sh 0"]);
		shown = next(shown, [p(2, "b", 2000)]);
		// a row that was there when the order began to hold stays
		expect(seen(shown)).toEqual(["a 3000 ended", "b 2000"]);
	});

	it("does the same inside an app", () => {
		const grouped = { group: true };
		let shown = next(null, [p(1, "a", 3000, "one")], grouped);
		shown = next(
			shown,
			[p(1, "a", 3000, "one"), p(2, "b", 0, "one"), p(3, "c", 0, "two")],
			grouped,
		);
		shown = next(shown, [p(1, "a", 3000, "one")], grouped);
		expect(ids(shown)).toEqual(["g:stack:one", "1:101"]);
	});

	it("keeps a row that came and ended when it is asked for", () => {
		const first = next(null, [p(1, "a", 3000)]);
		const came = next(first, [p(1, "a", 3000), p(2, "b", 0)]);
		const { rows, all } = buildRows([p(1, "a", 3000)], view);
		const kept = holdOrder(came, rows, all, { keep: new Set(["2:102"]) });
		expect(seen(kept)).toEqual(["a 3000", "b 0 ended"]);
	});

	it("calls nothing ended when the list does not have every process", () => {
		const first = next(null, [p(1, "a", 3000), p(2, "b", 2000)]);
		const { rows, all } = buildRows([p(2, "b", 2000)], view);
		const cut = holdOrder(first, rows, all, { truncated: true });
		expect(cut.map((s) => [s.row.name, s.ended, s.unlisted === true])).toEqual([
			["a", false, true],
			["b", false, false],
		]);
	});
});
