import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { NOW, presence } from "./fixtures";
import { dayShares, PresenceStrip, percent, STRIP_DAYS } from "./PresenceStrip";

const DAY = 86_400_000;

describe("dayShares", () => {
	it("is online for the days inside an open interval and not observed before the first one", () => {
		const days = dayShares([{ from: NOW - 10 * DAY, to: null }], NOW);
		expect(days).toHaveLength(STRIP_DAYS);
		expect(days.slice(0, 20).every((d) => d.share === null)).toBe(true);
		expect(days.slice(20).every((d) => d.share === 1)).toBe(true);
	});

	it("takes the share of the day for a gap, and only the observed part of the first day", () => {
		const half = NOW - 12 * 3_600_000;
		const days = dayShares(
			[
				{ from: NOW - 3 * DAY, to: NOW - 2 * DAY },
				{ from: half, to: null },
			],
			NOW,
		);
		// the last day (NOW-1d..NOW): online for its second half
		expect(days[29]?.share).toBeCloseTo(0.5, 5);
		// the day before it: offline all day
		expect(days[28]?.share).toBe(0);
		// the first observed day is the 24 hours that end at NOW-2d: online for all of them
		expect(days[27]?.share).toBe(1);
	});

	it("is not observed anywhere without intervals", () => {
		expect(dayShares([], NOW).every((d) => d.share === null)).toBe(true);
	});
});

describe("percent", () => {
	it("rounds, and never shows a little uptime as nothing", () => {
		expect(percent(0.974)).toBe("97 %");
		expect(percent(1)).toBe("100 %");
		expect(percent(0.001)).toBe("<1 %");
		expect(percent(0)).toBe("0 %");
	});
});

describe("PresenceStrip", () => {
	it("draws 30 day columns and the uptime", () => {
		const { container } = render(
			<PresenceStrip presence={presence({ uptime: 0.974 })} now={NOW} />,
		);
		expect(container.querySelectorAll("svg g[data-day]")).toHaveLength(30);
		expect(screen.getByText("97 % online over the last 30 days")).toBeTruthy();
		expect(screen.getByRole("img").getAttribute("aria-label")).toMatch(
			/97 % online/,
		);
		// the days of the 10 days of presence are filled
		expect(container.querySelectorAll(".net-strip-on")).toHaveLength(10);
	});

	it("says so before anything was observed", () => {
		const { container } = render(
			<PresenceStrip presence={{ intervals: [], uptime: null }} now={NOW} />,
		);
		expect(screen.getByText("Not observed yet")).toBeTruthy();
		expect(container.querySelectorAll(".net-strip-on")).toHaveLength(0);
		expect(container.querySelectorAll("g[data-day]")).toHaveLength(30);
	});
});
