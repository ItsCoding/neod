import { describe, expect, it } from "vitest";
import { chatOverWarning, computeBanners, monthOverWarning } from "./warnings";

const settings = { warnChatUsd: 5, warnMonthUsd: 100 };
const chat = (
	costMicros: number,
	state: "idle" | "running" | "failed" = "idle",
) => ({
	id: "c1",
	state,
	costMicros,
});

describe("the cost warnings", () => {
	it("trigger at the threshold, not below", () => {
		expect(chatOverWarning(4_999_999, 5)).toBe(false);
		expect(chatOverWarning(5_000_000, 5)).toBe(true);
		expect(monthOverWarning(99_999_999, 100)).toBe(false);
		expect(monthOverWarning(100_000_000, 100)).toBe(true);
		expect(monthOverWarning(null, 100)).toBe(false);
	});

	it("follow an edited threshold", () => {
		expect(chatOverWarning(2_000_000, 1.5)).toBe(true);
		expect(chatOverWarning(2_000_000, 7.5)).toBe(false);
	});

	it("show the chat banner and the month banner independently", () => {
		const base = {
			settings,
			stepLimit: null,
			dismissed: new Set<string>(),
		};
		expect(
			computeBanners({
				...base,
				chat: chat(1_000_000),
				monthMicros: 1_000_000,
			}),
		).toEqual([]);
		expect(
			computeBanners({
				...base,
				chat: chat(5_040_000),
				monthMicros: 1_000_000,
			}).map((b) => b.kind),
		).toEqual(["chat-cost"]);
		expect(
			computeBanners({
				...base,
				chat: chat(1_000_000),
				monthMicros: 101_370_000,
			}).map((b) => b.kind),
		).toEqual(["month-cost"]);
		expect(
			computeBanners({
				...base,
				chat: chat(6_000_000),
				monthMicros: 101_370_000,
			}).map((b) => b.kind),
		).toEqual(["chat-cost", "month-cost"]);
	});

	it("stay closed once dismissed, and come back when the threshold changes", () => {
		const first = computeBanners({
			chat: chat(6_000_000),
			settings,
			monthMicros: null,
			stepLimit: null,
			dismissed: new Set(),
		});
		const key = first[0]?.key ?? "";
		const closed = computeBanners({
			chat: chat(6_000_000),
			settings,
			monthMicros: null,
			stepLimit: null,
			dismissed: new Set([key]),
		});
		expect(closed).toEqual([]);
		const edited = computeBanners({
			chat: chat(6_000_000),
			settings: { warnChatUsd: 5.5, warnMonthUsd: 100 },
			monthMicros: null,
			stepLimit: null,
			dismissed: new Set([key]),
		});
		expect(edited.map((b) => b.kind)).toEqual(["chat-cost"]);
	});

	it("show nothing for a chat that does not exist yet", () => {
		expect(
			computeBanners({
				chat: null,
				settings,
				monthMicros: 1,
				stepLimit: { steps: 150, limit: 150 },
				dismissed: new Set(),
			}),
		).toEqual([]);
	});
});

describe("the step-limit banner", () => {
	const stepLimit = { steps: 150, limit: 150 };
	it("shows when the run ended at the limit", () => {
		const banners = computeBanners({
			chat: chat(0, "failed"),
			settings,
			monthMicros: null,
			stepLimit,
			dismissed: new Set(),
		});
		expect(banners).toMatchObject([
			{ kind: "step-limit", steps: 150, limit: 150 },
		]);
	});
	it("is gone while a run is active (after 'continue')", () => {
		expect(
			computeBanners({
				chat: chat(0, "running"),
				settings,
				monthMicros: null,
				stepLimit,
				dismissed: new Set(),
			}),
		).toEqual([]);
	});
});
