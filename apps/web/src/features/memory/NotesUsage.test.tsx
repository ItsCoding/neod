import type { MemoryNoteUsage } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { passesAxe } from "./axe-check";
import { computer, NOW } from "./fixtures";
import { NotesUsageCard } from "./NotesUsage";
import { type Api, makeApi } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const call = (device: string, plan: boolean, calls: number) => ({
	day: "2026-12-23",
	device,
	project: "p-invoice",
	plan,
	calls,
	input: calls * 7000,
	output: calls * 500,
});
const usage = (over: Partial<MemoryNoteUsage> = {}): MemoryNoteUsage => ({
	calls: [call("d-laptop", true, 141), call("d-server", false, 47)],
	pauses: [
		{
			device: "d-laptop",
			project: null,
			why: "plan",
			since: NOW - 86_400_000,
			until: NOW - 80_000_000,
		},
	],
	notes: 214,
	sessions: 61,
	...over,
});

const show = (project = "") => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<NotesUsageCard project={project} />
		</QueryClientProvider>,
	);
};

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	vi.setSystemTime(NOW);
	mockViewport(true);
	Object.assign(api, makeApi());
	api.memory.computers.list.query.mockResolvedValue([
		computer(),
		computer({ id: "d-server", name: "neo-host" }),
		computer({ id: "d-work", name: "work-laptop" }),
	]);
	api.memory.runningNotes.get.query.mockResolvedValue({
		who: "computer",
		except: ["d-work"],
		draws: true,
		paused: [],
	});
	api.memory.runningNotes.usage.query.mockResolvedValue(usage());
});

describe("what running notes used", () => {
	test("calls and tokens per computer, with no price and no percent", async () => {
		show();
		const card = await screen.findByRole("region", { name: "Running notes" });
		await waitFor(() => expect(card.textContent).toContain("work-laptop"));
		expect(card.textContent).toContain(
			"December: 214 notes from 61 sessions, 188 calls to Claude.",
		);
		const row = (name: string) =>
			screen.getByRole("row", { name: new RegExp(`^${name} `) }).textContent;
		expect(row("laptop")).toBe("laptopClaude plan141987,00070,500");
		expect(row("neo-host")).toBe("neo-hostAPI key47329,00023,500");
		expect(row("work-laptop")).toBe("work-laptopSwitched off000");
		expect(card.textContent).toContain(
			"because the Claude plan was nearly used up",
		);
		expect(card.textContent).not.toMatch(/[$%]/);
	});

	test("one project: only its calls", async () => {
		show("p-other");
		const card = await screen.findByRole("region", { name: "Running notes" });
		expect(card.textContent).toContain("December: 0 calls to Claude.");
	});

	test("nothing while notes are off and none were made", async () => {
		api.memory.runningNotes.get.query.mockResolvedValue({
			who: "off",
			except: [],
			draws: true,
			paused: [],
		});
		api.memory.runningNotes.usage.query.mockResolvedValue(
			usage({ calls: [], pauses: [], notes: 0, sessions: 0 }),
		);
		const { container } = show();
		await waitFor(() =>
			expect(api.memory.runningNotes.usage.query).toHaveBeenCalled(),
		);
		expect(container.textContent).toBe("");
	});

	test("says when it cannot be read", async () => {
		api.memory.runningNotes.usage.query.mockRejectedValue(new Error("boom"));
		show();
		expect(
			await screen.findByText("What running notes used cannot be read"),
		).toBeTruthy();
	});
});

test("passes axe", async () => {
	api.memory.runningNotes.usage.query.mockResolvedValue(usage());
	show();
	await screen.findByRole("table");
	await passesAxe();
});
