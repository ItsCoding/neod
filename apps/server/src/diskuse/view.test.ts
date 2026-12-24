import { DiskUseView, type DriveHealthList } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { dayStart } from "./days.js";
import type { CountedApp } from "./service.js";
import { type DiskUseViewDeps, diskUseRows, diskUseView } from "./view.js";

const GB = 1e9;
const ZONE = "UTC";
/** 24 Dec 2026, 14:20. */
const NOW = Date.UTC(2026, 11, 24, 14, 20);

const app = (
	kind: CountedApp["kind"],
	name: string,
	written: number,
	read = 0,
	part = "",
): CountedApp => ({
	kind,
	app: name,
	part,
	writtenBytes: written * GB,
	readBytes: read * GB,
});

const sum = (items: readonly { writtenBytes: number }[]) =>
	items.reduce((a, b) => a + b.writtenBytes, 0);

describe("diskUseRows", () => {
	test("a stack opens to its containers, which add up to it", () => {
		const { rows } = diskUseRows([
			app("stack", "photos", 5, 1, "photos-db-1"),
			app("stack", "photos", 3, 2, "photos-server-1"),
		]);
		expect(rows).toEqual([
			{
				id: "stack:photos",
				kind: "stack",
				name: "photos",
				writtenBytes: 8 * GB,
				readBytes: 3 * GB,
				parts: [
					{ name: "photos-db-1", writtenBytes: 5 * GB, readBytes: GB },
					{ name: "photos-server-1", writtenBytes: 3 * GB, readBytes: 2 * GB },
				],
			},
		]);
	});

	test("a machine and a stack of the same name are two rows; rest rows get their names", () => {
		const { rows } = diskUseRows([
			app("machine", "build", 2),
			app("stack", "build", 2, 0, "build-1"),
			app("ended", "", 1),
			app("host", "", 1),
			app("system", "", 1),
		]);
		expect(rows.map((r) => [r.id, r.name])).toEqual([
			["machine:build", "build"],
			["stack:build", "build"],
			["ended:", "Ended containers and builds"],
			["host:", "Other programs of the host"],
			["system:", "Not from one app"],
		]);
		expect(rows[0]?.parts).toEqual([]);
	});

	test("rows under 0.1 GB are one line, and the sums still add up", () => {
		const counted = [
			app("machine", "build", 12),
			app("machine", "a", 4),
			app("machine", "b", 3),
			app("machine", "c", 2),
			app("machine", "d", 1),
			app("program", "chrony", 0.01),
			app("program", "cron", 0.09, 0.09),
			// reads a lot and writes next to nothing: it stays
			app("program", "scrub", 0.001, 4),
		];
		const { rows, small, writtenBytes, readBytes } = diskUseRows(counted);
		expect(rows.map((r) => r.name)).toEqual([
			"build",
			"a",
			"b",
			"c",
			"d",
			"scrub",
		]);
		expect(small).toEqual({
			count: 2,
			writtenBytes: 0.1 * GB,
			readBytes: 0.09 * GB,
			names: ["cron", "chrony"],
		});
		expect(sum(rows) + (small?.writtenBytes ?? 0)).toBe(writtenBytes);
		expect(writtenBytes).toBe(sum(counted));
		expect(readBytes).toBe(4.09 * GB);
	});

	const tiny = (n: number) =>
		Array.from({ length: n }, (_, i) =>
			app("program", `p${i}`, (n - i) / 1000),
		);

	test("the five that wrote the most are listed, however little that is", () => {
		const { rows, small, writtenBytes } = diskUseRows([
			...tiny(8),
			// a rest row counts among the five like any row
			app("ended", "", 0.05),
		]);
		expect(rows.map((r) => r.name)).toEqual([
			"Ended containers and builds",
			"p0",
			"p1",
			"p2",
			"p3",
		]);
		expect(small?.names).toEqual(["p4", "p5", "p6", "p7"]);
		expect(sum(rows) + (small?.writtenBytes ?? 0)).toBeCloseTo(writtenBytes);
	});

	test("six tiny rows are six rows: folding one saves nothing", () => {
		const { rows, small } = diskUseRows(tiny(6));
		expect(rows).toHaveLength(6);
		expect(small).toBeNull();
	});

	test("the parts of a row have no such minimum", () => {
		const { rows } = diskUseRows([
			app("stack", "ci", 0.03, 0, "ci-a"),
			app("stack", "ci", 0.02, 0, "ci-b"),
			app("stack", "ci", 0.01, 0, "ci-c"),
		]);
		expect(rows[0]?.parts.map((p) => p.name)).toEqual(["3 smaller containers"]);
	});

	test("sums of absurd counters stop where the answer can still hold them", () => {
		const most = Number.MAX_SAFE_INTEGER;
		const counted: CountedApp[] = [
			// two parts of one stack, six rows, and more small ones for the folded line
			...["x", "y"].map((part) => ({
				kind: "stack" as const,
				app: "s",
				part,
				writtenBytes: most,
				readBytes: most,
			})),
			...["a", "b", "c", "d", "e", "f"].map((name) => ({
				kind: "machine" as const,
				app: name,
				part: "",
				writtenBytes: most,
				readBytes: most,
			})),
		];
		const view = diskUseView(deps({ since: NOW, rows: counted }), {
			box: "local",
			range: "today",
		});
		expect(DiskUseView.parse(view)).toEqual(view);
		expect(view.writtenBytes).toBe(most);
		expect(view.readBytes).toBe(most);
		expect(view.rows.find((r) => r.name === "s")?.writtenBytes).toBe(most);
	});

	test("one row under 0.1 GB stays a row", () => {
		const { rows, small } = diskUseRows([
			app("machine", "build", 12),
			app("program", "chrony", 0.01),
		]);
		expect(rows.map((r) => r.name)).toEqual(["build", "chrony"]);
		expect(small).toBeNull();
	});

	test("the small containers of a stack are one part, and the parts add up", () => {
		const { rows } = diskUseRows([
			app("stack", "ci", 4, 0, "ci-db-1"),
			app("stack", "ci", 0.02, 0, "ci-run-a"),
			app("stack", "ci", 0.03, 0, "ci-run-b"),
		]);
		expect(rows[0]?.parts.map((p) => p.name)).toEqual([
			"ci-db-1",
			"2 smaller containers",
		]);
		expect(sum(rows[0]?.parts ?? [])).toBe(rows[0]?.writtenBytes);
	});

	test("thousands of rows and parts stay within what the answer may hold", () => {
		const { rows, small, writtenBytes } = diskUseRows([
			...Array.from({ length: 900 }, (_, i) => app("container", `c${i}`, 1)),
			...Array.from({ length: 300 }, (_, i) =>
				app("stack", "big", 1, 0, `big-run-${i}`),
			),
		]);
		expect(rows).toHaveLength(500);
		expect(small?.count).toBe(401);
		expect(small?.names).toHaveLength(50);
		expect(sum(rows) + (small?.writtenBytes ?? 0)).toBe(writtenBytes);
		const big = rows.find((r) => r.name === "big");
		expect(big?.parts).toHaveLength(100);
		expect(big?.parts.at(-1)?.name).toBe("201 smaller containers");
		expect(sum(big?.parts ?? [])).toBe(300 * GB);
	});
});

const drive = (
	over: Partial<DriveHealthList["drives"][number]>,
): DriveHealthList["drives"][number] =>
	({
		box: "local",
		key: "0123456789abcdef",
		title: "NVMe SSD 1 TB",
		removable: false,
		unused: false,
		estimate: { kind: "wear", days: 90, basis: "", ask: false },
		...over,
	}) as DriveHealthList["drives"][number];

const BOXES: DriveHealthList["boxes"] = [
	{
		box: "local",
		name: "neo-host",
		color: "#4f95ff",
		away: null,
		noTool: false,
	},
	{
		box: "box-00000b02",
		name: "box-2",
		color: "#c78bff",
		away: { why: "offline", lastAt: 5 },
		noTool: false,
	},
];

function deps(o: {
	since?: number | null;
	lastAt?: number | null;
	firstDay?: string | null;
	rows?: CountedApp[];
	drives?: DriveHealthList["drives"];
}): DiskUseViewDeps & { asked: [string, number][] } {
	const asked: [string, number][] = [];
	return {
		asked,
		zone: ZONE,
		health: {
			list: () => ({ boxes: BOXES, drives: o.drives ?? [], at: NOW }),
		},
		counts: {
			appRows(box, days) {
				asked.push([box, days]);
				return o.rows ?? [];
			},
			counted: () => ({
				since: o.since ?? null,
				lastAt: o.lastAt ?? null,
				// the drives have older days
				firstDayOnly: false,
			}),
			firstDay: () => o.firstDay ?? null,
		},
	};
}

describe("diskUseView", () => {
	test("asks for the days of the range, names the boxes and keeps to the schema", () => {
		const d = deps({ since: NOW - 1000, rows: [app("machine", "m", 1)] });
		for (const [range, days] of [
			["today", 1],
			["7", 7],
			["30", 30],
		] as const) {
			const view = diskUseView(d, { box: "local", range });
			expect(DiskUseView.parse(view)).toEqual(view);
			expect(d.asked.at(-1)).toEqual(["local", days]);
		}
		expect(diskUseView(d, { box: "local", range: "7" }).boxes).toEqual([
			{ box: "local", name: "neo-host", color: "#4f95ff" },
			{ box: "box-00000b02", name: "box-2", color: "#c78bff" },
		]);
	});

	test("a box that is not there is not found", () => {
		expect(() =>
			diskUseView(deps({}), { box: "box-0000dead", range: "today" }),
		).toThrow("That box is not there any more");
	});

	test("a box that is away says when it was last counted, else when it last answered", () => {
		const input = { box: "box-00000b02", range: "today" } as const;
		expect(diskUseView(deps({ lastAt: 9 }), input).away).toEqual({
			why: "offline",
			lastAt: 9,
		});
		expect(diskUseView(deps({}), input).away).toEqual({
			why: "offline",
			lastAt: 5,
		});
	});

	test("the drives it links to are those of the box, without removable and unused ones", () => {
		const view = diskUseView(
			deps({
				drives: [
					drive({}),
					drive({ key: "1111111111111111", removable: true }),
					drive({ key: "2222222222222222", unused: true }),
					drive({ key: "3333333333333333", box: "box-00000b02" }),
				],
			}),
			{ box: "local", range: "today" },
		);
		expect(view.drives).toEqual([
			{ key: "0123456789abcdef", title: "NVMe SSD 1 TB", lifeDays: 90 },
		]);
	});

	test("counted since the counter says so, or the first stored day when that is older", () => {
		const since = (o: Parameters<typeof deps>[0]) =>
			diskUseView(deps(o), { box: "local", range: "30" }).since;
		// installed at 23:00: not moved back to the start of that day
		const evening = Date.UTC(2026, 11, 21, 23);
		expect(since({ since: evening, firstDay: "2026-12-21" })).toBe(evening);
		// the counters were lost or never stored, the days are there
		const first = dayStart("2026-11-24", ZONE);
		expect(since({ since: NOW, firstDay: "2026-11-24" })).toBe(first);
		expect(since({ since: null, firstDay: "2026-11-24" })).toBe(first);
		expect(since({ since: NOW })).toBe(NOW);
		expect(since({})).toBeNull();
	});
});

describe("diskUseView, the first day", () => {
	const first = (firstDay: string | null) =>
		diskUseView(deps({ since: NOW, firstDay }), {
			box: "local",
			range: "today",
		}).firstDayOnly;

	test("is about the apps' days: older days of the drives do not count", () => {
		expect(first(null)).toBe(true);
		expect(first("2026-12-24")).toBe(true);
		expect(first("2026-12-23")).toBe(false);
	});
});
