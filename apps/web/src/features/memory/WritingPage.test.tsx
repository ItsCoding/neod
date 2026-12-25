import {
	MemoryPageSettings,
	type MemoryRun,
	type MemoryWritingStatus,
} from "@neo/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { formatDate } from "@/lib/format";
import { mockViewport } from "@/test/media";
import { computer, project } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

const settings = (over: Partial<MemoryPageSettings> = {}) => ({
	...MemoryPageSettings.parse({}),
	...over,
});

const run = (over: Partial<MemoryRun> = {}): MemoryRun => ({
	id: "run-1",
	state: "done",
	startedAt: Date.UTC(2026, 11, 24, 2, 0),
	endedAt: Date.UTC(2026, 11, 24, 2, 14),
	pages: 2,
	paragraphs: 5,
	costMicros: 110_000,
	reason: null,
	...over,
});

const status = (
	over: Partial<MemoryWritingStatus> = {},
): MemoryWritingStatus => ({
	available: true,
	keyed: true,
	last: run(),
	spentMicros: 1_840_000,
	lastMonthMicros: 1_120_000,
	limitMicros: 5_000_000,
	resetsAt: Date.UTC(2027, 0, 1, 12),
	mayBeStoredUntil: null,
	...over,
});

function open(
	on: Partial<MemoryPageSettings> = {},
	state: Partial<MemoryWritingStatus> = {},
) {
	api.memory.writing.get.query.mockResolvedValue(settings(on));
	api.memory.writing.status.query.mockResolvedValue(status(state));
	return renderMemory("/memory/writing");
}

const switchOf = (name: string) => screen.findByRole("switch", { name });
const banner = async (title: string) =>
	(await screen.findByText(title)).closest(".banner") as HTMLElement;

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.writing.set.mutate.mockImplementation(async (input) => input);
});

describe("switching page writing on", () => {
	test("off says so, and nothing is sent before what goes is confirmed", async () => {
		open();
		expect(await banner("Page writing is off")).toBeTruthy();
		fireEvent.click(await switchOf("Write pages at night"));
		const dialog = await screen.findByRole("dialog");
		for (const words of [
			"facts of your projects",
			"titles of the pages",
			"Rules for writing",
			"my own sentences and headings",
			"Anthropic",
			"$5 a month",
		])
			expect(dialog.textContent).toContain(words);
		expect(api.memory.writing.set.mutate).not.toHaveBeenCalled();
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(api.memory.writing.set.mutate).not.toHaveBeenCalled();
	});

	test("closing the question puts the keyboard back on the switch", async () => {
		open();
		const on = await switchOf("Write pages at night");
		on.focus();
		fireEvent.click(on);
		const dialog = await screen.findByRole("dialog");
		fireEvent.keyDown(dialog, { key: "Escape" });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(on));
	});

	test("confirmed, with the own paragraphs as ticked", async () => {
		open();
		fireEvent.click(await switchOf("Write pages at night"));
		const dialog = await screen.findByRole("dialog");
		const tick = within(dialog).getByRole("checkbox");
		expect(tick).toHaveProperty("checked", true);
		fireEvent.click(tick);
		fireEvent.click(within(dialog).getByRole("button", { name: "Switch on" }));
		await waitFor(() =>
			expect(api.memory.writing.set.mutate).toHaveBeenCalledWith(
				settings({ on: true, checkMine: false }),
			),
		);
	});

	test("ticking the own paragraphs later asks again; taking the tick off does not", async () => {
		open({ on: true, checkMine: false });
		fireEvent.click(await switchOf("Also check my own paragraphs"));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("your own sentences and headings");
		expect(api.memory.writing.set.mutate).not.toHaveBeenCalled();
		fireEvent.click(
			within(dialog).getByRole("button", { name: "Send them too" }),
		);
		await waitFor(() =>
			expect(api.memory.writing.set.mutate).toHaveBeenCalledWith(
				settings({ on: true, checkMine: true }),
			),
		);
	});

	test("cannot be switched on while neod cannot write", async () => {
		open({}, { available: false });
		expect(await banner("neod can’t write pages")).toBeTruthy();
		expect(await switchOf("Write pages at night")).toHaveProperty(
			"disabled",
			true,
		);
	});
});

describe("the states", () => {
	test("no key: the way to the Assistant's settings", async () => {
		open({ on: true }, { keyed: false });
		const box = await banner("neod can’t write pages");
		expect(box.textContent).toContain("no key for the Assistant");
		expect(within(box).getByRole("link").getAttribute("href")).toBe(
			"/assistant/settings",
		);
		expect(screen.getByRole("button", { name: "Write now" })).toHaveProperty(
			"disabled",
			true,
		);
	});

	test("waiting for Anthropic", async () => {
		open({ on: true }, { last: run({ state: "waiting", endedAt: null }) });
		expect((await banner("Waiting for Anthropic")).textContent).toContain(
			"This can take up to a day.",
		);
	});

	test("limit reached says until when", async () => {
		open({ on: true }, { spentMicros: 5_000_000 });
		const box = await banner("This month’s limit is used up");
		expect(box.textContent).toContain(
			`Writing goes on on ${formatDate(Date.UTC(2027, 0, 1, 12))}`,
		);
	});

	test("failed says why", async () => {
		open(
			{ on: true },
			{ last: run({ state: "failed", reason: "expired", pages: 0 }) },
		);
		expect(
			(await banner("The last writing did not finish")).textContent,
		).toContain("Anthropic did not answer within a day.");
	});

	test("nothing new", async () => {
		open({ on: true }, { last: run({ pages: 0, paragraphs: 0 }) });
		expect(
			await screen.findByText(/Nothing new\. Nothing was written\./),
		).toBeTruthy();
	});

	test("a request that could not be deleted is said", async () => {
		open({}, { mayBeStoredUntil: Date.UTC(2027, 0, 20, 12) });
		expect(
			(await banner("A request may still be stored at Anthropic")).textContent,
		).toContain("29 days");
	});

	test("cost is marked as counted from Anthropic's numbers", async () => {
		open({ on: true });
		expect(
			await screen.findByText(/Counted from Anthropic’s own numbers\./),
		).toBeTruthy();
		expect(screen.getByText("$1.84 of $5.00")).toBeTruthy();
	});

	test("write now, and the log", async () => {
		api.memory.writing.runNow.mutate.mockResolvedValue({ result: "nothing" });
		api.memory.writing.runs.query.mockResolvedValue([
			run(),
			run({ id: "run-0", pages: 0, paragraphs: 0, costMicros: 0 }),
		]);
		open({ on: true });
		fireEvent.click(await screen.findByRole("button", { name: "Write now" }));
		expect(
			await screen.findByText("There is nothing new to write."),
		).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Open the log" }));
		await waitFor(() =>
			expect(document.querySelectorAll(".mm-log li")).toHaveLength(2),
		);
	});

	test("plain words only", async () => {
		api.memory.writing.runs.query.mockResolvedValue([run()]);
		open({ on: true }, { mayBeStoredUntil: Date.UTC(2027, 0, 20) });
		await screen.findByRole("button", { name: "Write now" });
		fireEvent.click(screen.getByRole("button", { name: "Open the log" }));
		await waitFor(() =>
			expect(document.querySelectorAll(".mm-log li")).toHaveLength(1),
		);
		expect(document.body.textContent).not.toMatch(
			/\b(batch|tokens?|sync|synced|successfully)\b|!/i,
		);
	});
});
