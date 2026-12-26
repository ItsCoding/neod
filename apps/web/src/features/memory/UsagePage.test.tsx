import "@/test/locale-en-gb";
import {
	MEMORY_TIMELINE_DEFAULTS,
	type MemoryDays,
	type MemoryLimit,
	type MemoryLimits,
	type MemorySpend,
} from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { computer, project } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";
import { resetTimeline } from "./timeline-store";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

// local times, so that the days are the same wherever the test runs
const at = (day: number, hour = 10, minute = 0) =>
	new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(23, 10, 14); // a Wednesday

const limit = (over: Partial<MemoryLimit> = {}): MemoryLimit => ({
	window: "seven_day",
	percent: 77,
	resetsAt: at(25, 20),
	asOf: at(23, 10, 12),
	device: "d-laptop",
	forecast: {
		verdict: "runs-out",
		percent: 77,
		asOf: at(23, 10, 12),
		resetsAt: at(25, 20),
		rate: 0.7,
		projected: 117,
		hitsAt: at(24, 19),
		safeRate: 0.4,
	},
	samples: [
		{ at: at(19, 9), percent: 10 },
		{ at: at(23, 10, 12), percent: 77 },
	],
	drops: [],
	earlier: true,
	...over,
});
const limits = (...list: MemoryLimit[]): MemoryLimits => ({
	accounts: list.length ? [{ devices: ["d-laptop"], limits: list }] : [],
});
const spend: MemorySpend = {
	from: at(18, 20),
	to: NOW,
	rows: [
		{
			key: "d-laptop",
			tokens: 3_000_000,
			cacheRead: 20_000_000,
			costUsd: 30,
			limitPart: 57.75,
		},
		{
			key: null,
			tokens: 1_000_000,
			cacheRead: 0,
			costUsd: null,
			limitPart: null,
		},
	],
	total: {
		tokens: 4_000_000,
		cacheRead: 20_000_000,
		costUsd: 30,
		unpriced: 0,
	},
};
const days: MemoryDays = {
	rows: [
		{ at: at(22, 11), key: "d-laptop", tokens: 2_000_000 },
		{ at: at(23, 9), key: "d-laptop", tokens: 1_000_000 },
	],
	noReport: [{ from: at(1), to: at(20, 0) }],
};

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	vi.useFakeTimers({ shouldAdvanceTime: true });
	vi.setSystemTime(NOW);
	mockViewport(true);
	resetTimeline();
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.timeline.settings.query.mockResolvedValue(
		MEMORY_TIMELINE_DEFAULTS,
	);
	api.memory.usage.limits.query.mockResolvedValue(
		limits(
			limit({
				window: "five_hour",
				percent: 34,
				resetsAt: at(23, 12, 40),
				forecast: {
					verdict: "ok",
					percent: 34,
					asOf: at(23, 10, 12),
					resetsAt: at(23, 12, 40),
					rate: 13,
					projected: 66,
					hitsAt: null,
					safeRate: 27,
				},
				samples: [{ at: at(23, 10, 12), percent: 34 }],
				earlier: false,
			}),
			limit(),
		),
	);
	api.memory.usage.spend.query.mockResolvedValue(spend);
	api.memory.usage.days.query.mockResolvedValue(days);
});
afterEach(() => vi.useRealTimers());

const user = () =>
	userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
const card = (name: string) => screen.findByRole("region", { name });

describe("the limits", () => {
	test("say how much is used, the forecast and the verdict in words", async () => {
		renderMemory("/memory/usage");
		const week = await card("Weekly limit");
		expect(within(week).getByText("77 %")).toBeTruthy();
		expect(within(week).getByText("Will run out")).toBeTruthy();
		expect(week.textContent).toContain(
			"At this pace the weekly limit is reached on Thursday evening",
		);
		expect(week.textContent).toContain("Resets Friday 20:00");
		expect(within(week).getByText(/Estimate from the average/)).toBeTruthy();
		const five = await card("5-hour limit");
		expect(within(five).getByText("On track")).toBeTruthy();
		expect(five.textContent).toContain(
			"about 66 % is used when it resets at 12:40",
		);
		expect(screen.getByText(/Last report 10:12, from laptop/)).toBeTruthy();
	});

	test("reached says when it resets", async () => {
		api.memory.usage.limits.query.mockResolvedValue(
			limits(
				limit({
					window: "five_hour",
					percent: 100,
					resetsAt: at(23, 12, 40),
					forecast: {
						verdict: "reached",
						percent: 100,
						asOf: at(23, 10, 12),
						resetsAt: at(23, 12, 40),
						rate: 30,
						projected: 100,
						hitsAt: null,
						safeRate: 0,
					},
				}),
			),
		);
		renderMemory("/memory/usage");
		const five = await card("5-hour limit");
		expect(within(five).getByText("Reached")).toBeTruthy();
		expect(five.textContent).toContain("Claude answers again at 12:40.");
	});

	test("unknown limits show a dash, never 0 %", async () => {
		api.memory.usage.limits.query.mockResolvedValue(limits());
		renderMemory("/memory/usage");
		const week = await card("Weekly limit");
		expect(within(week).getByText("Not known")).toBeTruthy();
		expect(within(week).getByText("—")).toBeTruthy();
		expect(week.textContent).not.toContain("0 %");
		expect(within(week).queryByRole("meter")).toBeNull();
	});

	test("an old reading shows its time", async () => {
		api.memory.usage.limits.query.mockResolvedValue(
			limits(limit({ asOf: at(20, 18, 2) })),
		);
		renderMemory("/memory/usage");
		const week = await card("Weekly limit");
		expect(week.textContent).toContain("as of Sun 18:02");
		expect(week.textContent).toContain(
			"That counts on nothing having been used since Sunday 18:02.",
		);
	});

	test("two accounts are named apart", async () => {
		api.memory.usage.limits.query.mockResolvedValue({
			accounts: [
				{ devices: ["d-laptop"], limits: [limit()] },
				{ devices: ["d-desk"], limits: [limit({ percent: 12 })] },
			],
		});
		renderMemory("/memory/usage");
		expect(await card("Weekly limit, account of laptop")).toBeTruthy();
		expect(
			await card("Weekly limit, account of A removed computer"),
		).toBeTruthy();
	});
});

describe("over the window", () => {
	test("the chart reads by keyboard, and its table has the same numbers", async () => {
		renderMemory("/memory/usage");
		const section = await card("Over the window");
		const chart = within(section).getByRole("group", {
			name: /Weekly limit: 77 % used/,
		});
		expect(chart.getAttribute("tabindex")).toBe("0");
		const u = user();
		chart.focus();
		await u.keyboard("{Home}");
		expect(within(section).getByRole("status").textContent).toContain("0 %");
		await u.click(within(section).getByRole("button", { name: "Table" }));
		const table = within(section).getByRole("table");
		expect(table.textContent).toContain("77 %");
		expect(table.textContent).toContain("10 %");
		expect(table.textContent).toContain("Forecast (estimate)");
	});

	test("a limit full near the reset: the two times do not lie on each other", async () => {
		api.memory.usage.limits.query.mockResolvedValue(
			limits(
				limit({
					forecast: {
						...limit().forecast,
						hitsAt: at(25, 16),
					} as MemoryLimit["forecast"],
				}),
			),
		);
		renderMemory("/memory/usage");
		const section = await card("Over the window");
		const full = await within(section).findByText(/^full ≈/);
		const reset = within(section).getByText(/^reset (?!used)/);

		expect(full.getAttribute("y")).toBe(reset.getAttribute("y"));
		// both end their text at x: the reset time is about 100 px wide
		expect(Number(reset.getAttribute("x"))).toBeGreaterThanOrEqual(
			Number(full.getAttribute("x")) + 110,
		);
	});

	test("what nothing is known of is hatched, not drawn as a line", async () => {
		api.memory.usage.days.query.mockResolvedValue({
			rows: [],
			noReport: [{ from: at(21, 0), to: NOW }],
		});
		api.memory.usage.limits.query.mockResolvedValue(
			limits(
				limit({
					asOf: at(21, 0),
					samples: [
						{ at: at(19, 9), percent: 10 },
						{ at: at(21, 0), percent: 52 },
					],
					percent: 52,
				}),
			),
		);
		renderMemory("/memory/usage");
		const section = await card("Over the window");
		await waitFor(() =>
			expect(section.querySelector("[data-gap]")).toBeTruthy(),
		);
		expect(within(section).getByText("no data")).toBeTruthy();
	});

	test("the week before can be looked at", async () => {
		renderMemory("/memory/usage");
		const section = await card("Over the window");
		await user().click(
			within(section).getByRole("button", {
				name: "Earlier week of the limit",
			}),
		);
		await waitFor(() =>
			expect(api.memory.usage.limits.query).toHaveBeenCalledWith({ back: 1 }),
		);
	});
});

describe("tokens per day and who used it", () => {
	test("a day nobody reported has no 0", async () => {
		renderMemory("/memory/usage");
		const section = await card("Tokens per day");
		await user().click(within(section).getByRole("button", { name: "Table" }));
		const table = within(section).getByRole("table");
		const rows = within(table).getAllByRole("row");
		expect(rows[1]?.textContent).toContain("Wed 23 Dec");
		expect(rows[1]?.textContent).toContain("1.0 M");
		expect(rows.at(-1)?.textContent).toContain("No data: no computer reported");
		// between two reports, nothing used is 0
		expect(rows[3]?.textContent).toContain("0");
	});

	test("estimates are marked; folders answered No have no name", async () => {
		renderMemory("/memory/usage");
		const section = await card("Who used it");
		const table = await within(section).findByRole("table");
		expect(table.textContent).toContain("Part of the 77 % (estimate)");
		expect(table.textContent).toContain("Cost (estimate)");
		expect(table.textContent).toContain("≈ 58 %");
		expect(within(table).getByText("Folders answered No")).toBeTruthy();
		expect(section.textContent).toContain("Your plan is not billed per token.");
		await user().click(
			within(section).getByRole("button", { name: "Project" }),
		);
		await waitFor(() =>
			expect(api.memory.usage.spend.query).toHaveBeenCalledWith({
				period: "week",
				by: "project",
			}),
		);
	});

	test("tokens without a price are said to be missing from the amount", async () => {
		api.memory.usage.spend.query.mockResolvedValue({
			...spend,
			total: { ...spend.total, unpriced: 1_000_000 },
		});
		renderMemory("/memory/usage");
		const section = await card("Who used it");
		await within(section).findByRole("table");
		expect(section.textContent).toContain(
			"The amount leaves out 1.0 M tokens neod has no price for.",
		);
	});

	test("with cost switched off no amount is shown", async () => {
		api.memory.timeline.settings.query.mockResolvedValue({
			...MEMORY_TIMELINE_DEFAULTS,
			cost: false,
		});
		api.memory.usage.spend.query.mockResolvedValue({
			...spend,
			rows: spend.rows.map((r) => ({ ...r, costUsd: null })),
			total: { ...spend.total, costUsd: null },
		});
		renderMemory("/memory/usage");
		const section = await card("Who used it");
		await within(section).findByRole("table");
		expect(section.textContent).not.toContain("$");
		expect(section.textContent).not.toContain("Cost");
	});
});
