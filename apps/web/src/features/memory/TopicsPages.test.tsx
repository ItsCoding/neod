import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { fact } from "./facts-fixtures";
import { project } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";

// The screens about topics, "Keep to itself" and sorting in. Made-up projects and sentences only.

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const confirmed = vi.hoisted(() => vi.fn());
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => confirmed,
	useConfirm: () => ({ requestConfirm: vi.fn() }),
}));

const topic = (id: string, name: string, facts: number) => ({
	id,
	name,
	hidden: false,
	facts,
	projects: [
		{ project: "p1", name: "garden-planner", facts },
		{ project: "p2", name: "recipe-box", facts: 1 },
	],
});

beforeEach(() => {
	vi.resetAllMocks();
	localStorage.clear();
	mockViewport(true);
	Object.assign(api, makeApi());
	confirmed.mockImplementation((run: () => Promise<unknown>) => run());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([]);
	api.memory.receiving.state.query.mockResolvedValue({
		open: true,
		reason: null,
	});
});

describe("topics", () => {
	test("are listed, and two that look alike can be merged", async () => {
		api.memory.topics.list.query.mockResolvedValue({
			topics: [topic("t1", "Watering", 3), topic("t2", "Waterings", 1)],
			alike: [{ from: "t2", into: "t1" }],
		});
		api.memory.topics.merge.mutate.mockResolvedValue(undefined);
		const user = userEvent.setup();
		renderMemory("/memory/topics");
		await user.click(
			await screen.findByRole("button", { name: "Merge into Watering" }),
		);
		expect(api.memory.topics.merge.mutate).toHaveBeenCalledWith({
			id: "t2",
			into: "t1",
		});
	});

	test("a topic's name is text and is in no address", async () => {
		api.memory.topics.list.query.mockResolvedValue({
			topics: [topic("t1", "<b>Watering</b>", 3)],
			alike: [],
		});
		renderMemory("/memory/topics");
		const row = await screen.findByRole("link", { name: /Watering/ });
		expect(row.getAttribute("href")).toBe("/memory/topics/t1");
		expect(row.querySelector("b b")).toBeNull();
	});
});

describe("a fact said in other words too", () => {
	const first = fact({ id: "f1", text: "The beds are watered at night" });
	const other = fact({ id: "f2", text: "Watering happens in the night" });

	beforeEach(() => {
		api.memory.facts.get.query.mockResolvedValue({
			fact: { ...first, level: "seen", said: 2 },
			history: [],
			same: [other],
		});
		api.memory.facts.confirm.mutate.mockResolvedValue(undefined);
		api.memory.facts.split.mutate.mockResolvedValue(undefined);
	});

	test("shows every wording before all of them count as the owner's", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/facts/f1");
		await user.click(await screen.findByRole("button", { name: "It is true" }));
		expect(api.memory.facts.confirm.mutate).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("Watering happens in the night");
		await user.click(
			screen.getAllByRole("button", { name: "It is true" }).at(-1) as Element,
		);
		await waitFor(() =>
			expect(api.memory.facts.confirm.mutate).toHaveBeenCalledWith({
				id: "f1",
				shown: ["f2"],
			}),
		);
	});

	test("shows every wording before all of them are marked wrong", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/facts/f1");
		await user.click(await screen.findByRole("button", { name: "Mark wrong" }));
		expect(api.memory.facts.wrong.mutate).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("Watering happens in the night");
		await user.click(
			screen.getAllByRole("button", { name: "Mark wrong" }).at(-1) as Element,
		);
		await waitFor(() =>
			expect(api.memory.facts.wrong.mutate).toHaveBeenCalledWith({
				ids: ["f1"],
				shown: ["f2"],
			}),
		);
	});

	test("splits one off, and shows all of them before deleting", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/facts/f1");
		await user.click(
			await screen.findByRole("button", { name: "Not the same" }),
		);
		expect(api.memory.facts.split.mutate).toHaveBeenCalledWith({ id: "f2" });
		await user.click(screen.getByRole("button", { name: "Delete…" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("Delete all 2 of these?");
		expect(dialog.textContent).toContain("Watering happens in the night");
	});
});

describe("keep to itself", () => {
	test("says that shared agent files still go out, and switches", async () => {
		api.memory.projects.get.query.mockResolvedValue({
			...project(),
			latest: [],
		});
		api.memory.topics.ofProject.query.mockResolvedValue({
			apart: false,
			topics: [{ id: "t1", name: "Watering", others: 2 }],
		});
		api.memory.projects.keepApart.mutate.mockResolvedValue(undefined);
		const user = userEvent.setup();
		renderMemory(`/memory/projects/${project().id}`);
		const toggle = await screen.findByRole("switch", {
			name: /Keep to itself/,
		});
		expect(
			screen.getByText(/Agent files you share from this project still go/),
		).toBeTruthy();
		await user.click(toggle);
		expect(api.memory.projects.keepApart.mutate).toHaveBeenCalledWith({
			project: project().id,
			apart: true,
		});
	});
});

describe("sorting in", () => {
	const estimate = {
		facts: 40,
		stays: 2,
		prices: [
			{
				model: "claude-sonnet-5-6",
				estimateMicros: 120_000,
				capMicros: 200_000,
			},
			{
				model: "claude-haiku-5-5",
				estimateMicros: 6_000,
				capMicros: 30_000,
			},
		],
	};

	test("shows the price first and starts only when asked, with what was shown", async () => {
		api.memory.sort.view.query.mockResolvedValue({
			key: true,
			unsorted: 42,
			run: null,
		});
		api.memory.sort.estimate.query.mockResolvedValue(estimate);
		api.memory.sort.start.mutate.mockResolvedValue(undefined);
		const user = userEvent.setup();
		renderMemory("/memory/sort");
		const start = await screen.findByRole("button", {
			name: "Sort in for about $0.12",
		});
		expect(api.memory.sort.start.mutate).not.toHaveBeenCalled();
		expect(screen.getByText("at most $0.20")).toBeTruthy();
		await user.click(start);
		expect(api.memory.sort.start.mutate).toHaveBeenCalledWith({
			model: "claude-sonnet-5-6",
			capMicros: 200_000,
		});
	});

	const stoppedRun = {
		state: "stopped",
		model: "claude-sonnet-5-6",
		total: 60,
		through: 20,
		sorted: 17,
		stayed: 2,
		unanswered: 1,
		costMicros: 110_000,
		capMicros: 130_000,
		reason: "restored",
		made: { topics: 2, joined: 0, replaced: 0, asked: 0, faded: 0 },
	};

	test("says the most going on can still cost, and why it stopped", async () => {
		api.memory.sort.view.query.mockResolvedValue({
			key: true,
			unsorted: 40,
			run: stoppedRun,
		});
		api.memory.sort.estimate.query.mockResolvedValue(estimate);
		renderMemory("/memory/sort");
		expect(
			await screen.findByText("at most $0.20 more, $0.31 in all"),
		).toBeTruthy();
		const page = document.body.textContent ?? "";
		expect(page).toContain("A backup was restored");
		expect(page).toContain("2 facts stayed on this server");
		expect(page).toContain("1 fact got no answer");
	});

	test("shows that it is being taken back", async () => {
		api.memory.sort.view.query.mockResolvedValue({
			key: true,
			unsorted: 40,
			run: { ...stoppedRun, state: "undoing", reason: null },
		});
		renderMemory("/memory/sort");
		expect(await screen.findByText(/Taking back/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
	});

	test("says what a run made and takes it back after a question", async () => {
		api.memory.sort.view.query.mockResolvedValue({
			key: true,
			unsorted: 0,
			run: {
				state: "done",
				model: "claude-sonnet-5-6",
				total: 40,
				through: 40,
				sorted: 40,
				stayed: 0,
				unanswered: 0,
				costMicros: 110_000,
				capMicros: 200_000,
				reason: null,
				made: { topics: 6, joined: 4, replaced: 1, asked: 0, faded: 9 },
			},
		});
		api.memory.sort.undo.mutate.mockResolvedValue(undefined);
		const user = userEvent.setup();
		renderMemory("/memory/sort");
		await user.click(
			await screen.findByRole("button", { name: "Undo sorting…" }),
		);
		expect(api.memory.sort.undo.mutate).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Undo sorting" }));
		expect(api.memory.sort.undo.mutate).toHaveBeenCalled();
	});
});
