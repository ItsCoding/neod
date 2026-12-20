import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { item, run, strip } from "../test-fixtures";
import {
	attentionCount,
	daysWords,
	dayWord,
	groupByDay,
	inKindFilter,
	overviewSections,
	parseFilter,
	parseKindFilter,
	parseResultFilter,
	resultFilterOf,
	runAllText,
	scheduleLine,
	stripSummary,
	stripWeeks,
} from "./model";
import { Strip } from "./parts";

describe("the Overview filter in the address", () => {
	it("reads the five states and the old spelling ok", () => {
		for (const state of ["protected", "overdue", "failed", "never", "off"])
			expect(parseFilter(state)).toBe(state);
		expect(parseFilter("ok")).toBe("protected");
	});

	it("shows everything for anything else", () => {
		expect(parseFilter("nonsense")).toBeNull();
		expect(parseFilter(undefined)).toBeNull();
		expect(parseFilter(3)).toBeNull();
	});

	it("counts never, failed, overdue and incomplete as needing a look", () => {
		expect(
			attentionCount({
				never: 2,
				failed: 1,
				overdue: 3,
				incomplete: 2,
				off: 9,
				protected: 4,
			}),
		).toBe(8);
		expect(attentionCount({})).toBe(0);
	});
});

describe("the sections of the Overview", () => {
	const items = [
		item({ id: "a", name: "zed", state: "protected" }),
		item({ id: "b", name: "alpha", state: "never" }),
		item({ id: "c", name: "beta", state: "failed" }),
		item({ id: "d", name: "gamma", state: "off" }),
		item({ id: "e", name: "delta", state: "overdue" }),
		item({ id: "f", name: "omega", state: "protected" }),
	];

	it("puts never, failed and overdue under Needs attention, then Protected, then Off", () => {
		const sections = overviewSections(items, null);
		expect(sections.map((s) => s.title)).toEqual([
			"Needs attention",
			"Protected",
			"Off",
		]);
		expect(sections[0]?.items.map((i) => i.state)).toEqual([
			"never",
			"failed",
			"overdue",
		]);
		expect(sections[1]?.items.map((i) => i.name)).toEqual(["omega", "zed"]);
	});

	it("shows one section of that state with a filter", () => {
		const sections = overviewSections(items, "failed");
		expect(sections).toHaveLength(1);
		expect(sections[0]?.items.map((i) => i.id)).toEqual(["c"]);
	});

	it("leaves out a section with nothing in it", () => {
		const sections = overviewSections([item({ state: "protected" })], null);
		expect(sections.map((s) => s.id)).toEqual(["protected"]);
	});

	it("orders machines before stacks before neod inside a state", () => {
		const sections = overviewSections(
			[
				item({ id: "s", kind: "stack", name: "a-stack" }),
				item({ id: "n", kind: "neo", name: "neo" }),
				item({ id: "m", kind: "machine", name: "z-machine" }),
			],
			null,
		);
		expect(sections[0]?.items.map((i) => i.id)).toEqual(["m", "s", "n"]);
	});
});

describe("the strip", () => {
	it("is four weeks of seven, oldest first", () => {
		const weeks = stripWeeks(strip({ 0: "done", 27: "failed" }));
		expect(weeks).toHaveLength(4);
		expect(weeks.every((w) => w.length === 7)).toBe(true);
		expect(weeks[0]?.[0]).toBe("done");
		expect(weeks[3]?.[6]).toBe("failed");
	});

	it("says how many days were backed up, failed or skipped", () => {
		expect(
			stripSummary(
				strip({
					1: "done",
					2: "done",
					3: "failed",
					4: "skipped",
					5: "running",
				}),
			),
		).toBe("The last four weeks: 2 backed up, 1 failed, 1 skipped");
	});

	it("renders every cell with its state", () => {
		const cells = strip({
			0: "done",
			1: "failed",
			2: "skipped",
			3: "running",
		});
		render(<Strip cells={cells} />);
		const strips = screen.getByTestId("bk-strip");
		const drawn = Array.from(strips.querySelectorAll("[data-cell]"));
		expect(drawn).toHaveLength(28);
		expect(drawn.slice(0, 5).map((c) => c.getAttribute("data-cell"))).toEqual([
			"done",
			"failed",
			"skipped",
			"running",
			"none",
		]);
		expect(strips.getAttribute("aria-label")).toBe(
			"The last four weeks: 1 backed up, 1 failed, 1 skipped",
		);
		expect(drawn[1]?.getAttribute("title")).toBe("failed");
		expect(drawn[4]?.getAttribute("title")).toBe("not planned");
	});

	it("leaves a gap after each of the first three weeks", () => {
		render(<Strip cells={strip({})} />);
		const gaps = document.querySelectorAll(".wk");
		expect(gaps).toHaveLength(3);
	});
});

describe("the Timeline's filters", () => {
	it("reads kind and result from the address and falls back to all", () => {
		expect(parseKindFilter("stacks")).toBe("stacks");
		expect(parseKindFilter("servers")).toBe("servers");
		expect(parseKindFilter("junk")).toBe("all");
		expect(parseResultFilter("failed")).toBe("failed");
		expect(parseResultFilter(undefined)).toBe("all");
	});

	it("matches groups: other servers match every server group", () => {
		expect(inKindFilter("server:abc", "servers")).toBe(true);
		expect(inKindFilter("stacks", "servers")).toBe(false);
		expect(inKindFilter("machines", "machines")).toBe(true);
		expect(inKindFilter("this-host", "all")).toBe(true);
	});

	it("counts an interrupted run as failed", () => {
		expect(resultFilterOf(run({ result: "interrupted" }))).toBe("failed");
		expect(resultFilterOf(run({ result: "succeeded" }))).toBe("done");
		expect(resultFilterOf(run({ result: "skipped" }))).toBe("skipped");
		expect(resultFilterOf(run({ result: "running" }))).toBe("running");
	});
});

describe("days in the Timeline", () => {
	const noon = Date.UTC(2026, 11, 15, 12, 0);

	it("groups runs by day in the host's zone, keeping the order", () => {
		const days = groupByDay(
			[
				run({ id: "1", startedAt: noon }),
				run({ id: "2", startedAt: noon - 3_600_000 }),
				run({ id: "3", startedAt: noon - 86_400_000 }),
			],
			"Europe/Berlin",
		);
		expect(days.map((d) => d.runs.map((r) => r.id))).toEqual([
			["1", "2"],
			["3"],
		]);
	});

	it("moves a run near midnight to the day of the host's zone", () => {
		// 23:30 UTC is 00:30 the next day in Berlin
		const late = Date.UTC(2026, 11, 14, 23, 30);
		const days = groupByDay(
			[
				run({ id: "a", startedAt: late }),
				run({ id: "b", startedAt: late - 3_600_000 }),
			],
			"Europe/Berlin",
		);
		expect(days).toHaveLength(2);
	});

	it("calls the days Today and Yesterday", () => {
		expect(dayWord(noon, noon, "Europe/Berlin")).toBe("Today");
		expect(dayWord(noon - 86_400_000, noon, "Europe/Berlin")).toBe("Yesterday");
		expect(dayWord(noon - 5 * 86_400_000, noon, "Europe/Berlin")).not.toMatch(
			/Today|Yesterday/,
		);
	});
});

describe("schedules in words", () => {
	const schedule = item().schedule;

	it("says daily with the time and what is kept", () => {
		expect(scheduleLine(schedule, true)).toBe(
			"Daily 03:30 · keeps 7 daily, 4 weekly, 6 monthly",
		);
	});

	it("names the days when not every day", () => {
		expect(daysWords(["sat", "mon"])).toBe("Mon, Sat");
		expect(daysWords([])).toBe("Every day");
		expect(scheduleLine({ ...schedule, days: ["sun"] }, true)).toMatch(
			/^Sun 03:30/,
		);
	});

	it("says off when the schedule is off", () => {
		expect(scheduleLine(schedule, false)).toMatch(/^Off/);
	});
});

describe("what Back up everything says when the server answers", () => {
	it("says one runs now and the rest follow", () => {
		expect(runAllText({ started: 1, queued: 4 })).toBe(
			"Backing up 1 item now, 4 more follow",
		);
		expect(runAllText({ started: 1, queued: 0 })).toBe("Backing up 1 item");
	});

	it("says a run is going already, and how many wait", () => {
		expect(runAllText({ started: 0, queued: 3 })).toBe(
			"A backup run is going already, 3 more follow",
		);
		expect(runAllText({ started: 0, queued: 0 })).toBe(
			"Nothing was due to start",
		);
	});
});
