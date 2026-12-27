import { MEMORY_TIMELINE_DEFAULTS, type MemoryWeek } from "@neo/shared";
import { cleanup, screen, within } from "@testing-library/react";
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

const at = (day: number, hour = 10) => new Date(2026, 11, day, hour).getTime();
const NOW = at(23, 12); // a Wednesday

const counts = [
	{
		project: "p-invoice",
		sessions: 3,
		commits: 2,
		added: 10,
		removed: 4,
		prs: 1,
		facts: 0,
		notes: 0,
	},
];
const source = (
	title: string,
	over: Partial<MemoryWeek["sources"][number]> = {},
) => ({
	kind: "session" as const,
	project: "p-invoice",
	at: at(15),
	title,
	session: "s-1",
	url: null,
	...over,
});
const HTML = '<img src=x onerror="alert(1)">';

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
	api.memory.timeline.range.query.mockResolvedValue({
		entries: [],
		more: false,
		late: [],
		lost: [],
		silent: [],
		first: at(1),
	});
});
afterEach(() => vi.useRealTimers());

const ask = async () => {
	renderMemory("/memory/timeline");
	const button = await screen.findByRole("button", {
		name: "What did I do last week?",
	});
	await userEvent
		.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) })
		.click(button);
};

describe("what did I do last week", () => {
	test("says what is sent and asks nothing before the click", async () => {
		renderMemory("/memory/timeline");
		expect(await screen.findByText(/to Anthropic/)).toBeTruthy();
		expect(api.memory.timeline.answer.mutate).not.toHaveBeenCalled();
	});

	test("shows the counts, the parts with numbered sources and who wrote them", async () => {
		api.memory.timeline.answer.mutate.mockResolvedValue({
			counts,
			sources: [
				source(`${HTML} break pages`),
				source("Pull request 4: Cedar (open)", {
					kind: "pr",
					session: null,
					url: "https://github.com/example-user/garden/pull/4",
				}),
			],
			written: {
				parts: [
					{
						project: "p-invoice",
						text: `${HTML} You broke pages.`,
						sources: [1],
					},
				],
				open: [{ project: "p-invoice", text: "Not merged yet.", sources: [2] }],
			},
			why: null,
			leftOut: false,
		});
		await ask();
		const card = (await screen.findByRole("region", {
			name: "What did I do last week?",
		})) as HTMLElement;
		// the week before this one, Monday to Monday
		expect(api.memory.timeline.answer.mutate).toHaveBeenCalledWith({
			from: at(14, 0),
			to: at(21, 0),
			zone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
		});
		expect(card.textContent).toContain("3 sessions · 2 commits");
		expect(within(card).getByText(`${HTML} You broke pages.`)).toBeTruthy();
		expect(within(card).getByText("Still open")).toBeTruthy();
		expect(
			within(card).getByRole("link", { name: "Source 1" }).getAttribute("href"),
		).toBe("/memory/c/s-1");
		expect(
			within(card).getByRole("link", { name: "Source 2" }).getAttribute("href"),
		).toBe("https://github.com/example-user/garden/pull/4");
		expect(card.textContent).toContain("can be wrong");
		expect(card.textContent).toContain(
			"A squash may count the same lines twice.",
		);
		expect(card.querySelector("img")).toBeNull();
		await userEvent
			.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) })
			.click(within(card).getByRole("button", { name: "Close the answer" }));
		expect(screen.queryByText("Not merged yet.")).toBeNull();
	});

	test("a source over several days says its first and its last", async () => {
		api.memory.timeline.answer.mutate.mockResolvedValue({
			counts,
			sources: [
				source("Break PDF pages by row", { since: at(15), at: at(17) }),
			],
			written: {
				parts: [{ project: "p-invoice", text: "Pages.", sources: [1] }],
				open: [],
			},
			why: null,
			leftOut: false,
		});
		await ask();
		expect(await screen.findByText(/15 December to 17 December/)).toBeTruthy();
	});

	test.each([
		[
			"written",
			{
				parts: [{ project: "p-invoice", text: "Pages.", sources: [1] }],
				open: [],
			},
			null,
		],
		["listed", null, "failed"],
		["withheld", null, "withheld"],
	] as const)(
		"%s: says that something was left out",
		async (_, written, why) => {
			api.memory.timeline.answer.mutate.mockResolvedValue({
				counts,
				sources: [source("Break PDF pages by row")],
				written: written && {
					parts: [...written.parts],
					open: [...written.open],
				},
				why,
				leftOut: true,
			});
			await ask();
			expect(
				await screen.findByText(
					/a computer no longer says Yes to their project/,
				),
			).toBeTruthy();
		},
	);

	test.each([
		["off", /written answer is off/],
		["no-key", /Without the Assistant’s key/],
		["limit", /limit for Memory is reached/],
		["failed", /no usable answer/],
		["retention", /Choose Sonnet 5\.6 instead\. neod lists what happened\./],
	] as const)("%s: the list, and why", async (why, text) => {
		api.memory.timeline.answer.mutate.mockResolvedValue({
			counts,
			sources: [source("Break PDF pages by row")],
			written: null,
			why,
			leftOut: false,
		});
		await ask();
		expect(await screen.findByText("Break PDF pages by row")).toBeTruthy();
		expect(screen.getByText(text)).toBeTruthy();
		expect(screen.queryByText(/were left out/)).toBeNull();
	});

	test("beside the answer the Assistant can be asked something else", async () => {
		api.features.list.query.mockResolvedValue(["memory", "assistant"]);
		api.memory.timeline.answer.mutate.mockResolvedValue({
			counts,
			sources: [source("Break PDF pages by row")],
			written: null,
			why: "off",
			leftOut: false,
		});
		await ask();
		expect(
			(
				await screen.findByRole("link", {
					name: "Ask the Assistant something else",
				})
			).getAttribute("href"),
		).toBe("/assistant/new");
	});

	test("without the Assistant there is no such link", async () => {
		api.memory.timeline.answer.mutate.mockResolvedValue({
			counts,
			sources: [source("Break PDF pages by row")],
			written: null,
			why: "off",
			leftOut: false,
		});
		await ask();
		expect(await screen.findByText("Break PDF pages by row")).toBeTruthy();
		expect(screen.queryByText("Ask the Assistant something else")).toBeNull();
	});

	test("a week with nothing says so", async () => {
		api.memory.timeline.answer.mutate.mockResolvedValue({
			counts: [],
			sources: [],
			written: null,
			why: "empty",
			leftOut: false,
		});
		await ask();
		expect(await screen.findByText(/nothing to tell/)).toBeTruthy();
	});

	test("with the written answer switched off it does not speak of Anthropic", async () => {
		api.memory.timeline.settings.query.mockResolvedValue({
			...MEMORY_TIMELINE_DEFAULTS,
			answer: false,
		});
		renderMemory("/memory/timeline");
		expect(
			await screen.findByRole("button", {
				name: "What did I do last week?",
			}),
		).toBeTruthy();
		expect(screen.queryByText(/to Anthropic/)).toBeNull();
	});
});
