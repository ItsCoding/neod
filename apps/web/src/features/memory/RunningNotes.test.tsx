import type { MemoryNotesStatus, MemoryNoteUsage } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { passesAxe } from "./axe-check";
import { computer, DAY, NOW } from "./fixtures";
import { RunningNotesCard } from "./RunningNotes";
import { type Api, makeApi } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
const confirmed = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => {
		confirmed();
		return run();
	},
}));

const status = (over: Partial<MemoryNotesStatus> = {}): MemoryNotesStatus => ({
	who: "computer",
	except: [],
	draws: true,
	paused: [],
	...over,
});
const usage = (calls: MemoryNoteUsage["calls"] = []): MemoryNoteUsage => ({
	calls,
	pauses: [],
	notes: 0,
	sessions: 0,
});
const call = (device: string, plan: boolean, day = "2026-12-23") => ({
	day,
	device,
	project: "p-invoice",
	plan,
	calls: 2,
	input: 100,
	output: 10,
});

const show = () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<RunningNotesCard />
			</ToastProvider>
		</QueryClientProvider>,
	);
};
const card = () => screen.findByRole("region", { name: "Running notes" });

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	vi.setSystemTime(NOW);
	mockViewport(true);
	Object.assign(api, makeApi());
	api.memory.computers.list.query.mockResolvedValue([
		computer(),
		computer({ id: "d-server", name: "neo-host", platform: "linux" }),
		computer({ id: "d-gone", name: "gone-box", removedAt: NOW - DAY }),
	]);
	api.memory.runningNotes.get.query.mockResolvedValue(status());
	api.memory.runningNotes.usage.query.mockResolvedValue(
		usage([call("d-laptop", true), call("d-server", false)]),
	);
});

describe("Running notes in the settings", () => {
	test("says while it loads, and offers a new try when it cannot be read", async () => {
		api.memory.runningNotes.get.query.mockRejectedValue(new Error("boom"));
		show();
		expect(
			await screen.findByText("Running notes cannot be read"),
		).toBeTruthy();
		api.memory.runningNotes.get.query.mockResolvedValue(status());
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(await card()).toBeTruthy();
	});

	test("off: the choice and no computers", async () => {
		api.memory.runningNotes.get.query.mockResolvedValue(status({ who: "off" }));
		show();
		const c = await card();
		expect(screen.getByRole("radio", { name: /^Off/ })).toHaveProperty(
			"checked",
			true,
		);
		expect(c.textContent).toContain("after a compaction");
		expect(c.textContent).toContain("older conversations get none");
		expect(screen.queryByRole("switch")).toBeNull();
		expect(c.textContent).not.toContain("Who pays");
	});

	test("switching goes through the password step, which the server asks for", async () => {
		api.memory.runningNotes.get.query.mockResolvedValue(status({ who: "off" }));
		api.memory.runningNotes.set.mutate.mockImplementation(async ({ who }) => {
			api.memory.runningNotes.get.query.mockResolvedValue(status({ who }));
			return status({ who });
		});
		show();
		await card();
		await userEvent.click(
			screen.getByRole("radio", { name: /^While you work/ }),
		);
		await waitFor(() =>
			expect(api.memory.runningNotes.set.mutate).toHaveBeenCalledWith({
				who: "computer",
			}),
		);
		expect(confirmed).toHaveBeenCalledTimes(1);
		await userEvent.click(await screen.findByRole("radio", { name: /^Off/ }));
		await waitFor(() =>
			expect(api.memory.runningNotes.set.mutate).toHaveBeenLastCalledWith({
				who: "off",
			}),
		);
	});

	test("on the computers: a switch for each, and who pays in its row", async () => {
		show();
		const c = await card();
		expect(
			screen.getByRole("switch", { name: "Write notes on laptop" }),
		).toHaveProperty("checked", true);
		await waitFor(() =>
			expect(c.textContent).toContain(
				"Pays with its API key: each note call is billed to that key",
			),
		);
		expect(c.textContent).toContain("Pays with your Claude plan");
		expect(c.textContent).not.toContain("gone-box");
		expect(c.textContent).toContain("claude -p");
	});

	test("on the computers: what is sent, and when a call is made", async () => {
		show();
		const c = await card();
		await waitFor(() =>
			expect(c.textContent).toContain(
				"the session’s summary so far and the titles of the last notes",
			),
		);
		expect(c.textContent).toContain("at most 60 an hour for each project");
	});

	test("a computer that has not written yet says both ways of paying", async () => {
		api.memory.runningNotes.usage.query.mockResolvedValue(usage());
		show();
		const c = await card();
		expect(c.textContent).toContain(
			"Pays with your Claude plan, or with its API key where it runs with one",
		);
	});

	test("a computer switched off says so, and taking it back asks", async () => {
		api.memory.runningNotes.get.query.mockResolvedValue(
			status({ except: ["d-laptop"] }),
		);
		api.memory.runningNotes.except.mutate.mockResolvedValue(status());
		show();
		const c = await card();
		expect(c.textContent).toContain("No notes on this computer");
		const sw = screen.getByRole("switch", { name: "Write notes on laptop" });
		expect(sw).toHaveProperty("checked", false);
		await userEvent.click(sw);
		await waitFor(() =>
			expect(api.memory.runningNotes.except.mutate).toHaveBeenCalledWith({
				device: "d-laptop",
				except: false,
			}),
		);
		expect(confirmed).toHaveBeenCalledTimes(1);
	});

	test("a pause is said for its computer, without a percent", async () => {
		api.memory.runningNotes.get.query.mockResolvedValue(
			status({
				paused: [
					{
						device: "d-laptop",
						project: "p-invoice",
						why: "plan",
						since: NOW - 60_000,
						until: NOW + 3_600_000,
					},
				],
			}),
		);
		show();
		const c = await card();
		await waitFor(() =>
			expect(c.textContent).toContain(
				"Paused on laptop: your Claude plan is nearly used up",
			),
		);
		expect(c.textContent).not.toContain("%");
	});

	test("on neod without Draw facts it says that nothing is written", async () => {
		api.memory.runningNotes.get.query.mockResolvedValue(
			status({ who: "neod", draws: false }),
		);
		show();
		const c = await card();
		expect(c.textContent).toContain("neod writes no notes now");
		expect(c.textContent).toContain("inside the monthly limit of Draw facts");
		expect(
			screen.getByRole("switch", { name: "Write notes on laptop" }),
		).toBeTruthy();
	});

	test("no computers", async () => {
		api.memory.computers.list.query.mockResolvedValue([]);
		show();
		const c = await card();
		await waitFor(() =>
			expect(c.textContent).toContain("No computer is connected yet."),
		);
	});
});

describe("choosing by keyboard", () => {
	test("arrows only move; Space and Enter choose", async () => {
		api.memory.runningNotes.get.query.mockResolvedValue(status({ who: "off" }));
		api.memory.runningNotes.set.mutate.mockImplementation(async ({ who }) =>
			status({ who }),
		);
		show();
		await card();
		const radio = (name: RegExp) => screen.getByRole("radio", { name });
		radio(/^Off/).focus();
		await userEvent.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(radio(/^While you work/));
		await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}");
		expect(api.memory.runningNotes.set.mutate).not.toHaveBeenCalled();
		expect(radio(/^Off/)).toHaveProperty("checked", true);
		await userEvent.keyboard("{Enter}");
		await waitFor(() =>
			expect(api.memory.runningNotes.set.mutate).toHaveBeenCalledTimes(1),
		);
		radio(/^Off/).focus();
		await userEvent.keyboard("{ArrowDown}[Space]");
		await waitFor(() =>
			expect(api.memory.runningNotes.set.mutate).toHaveBeenLastCalledWith({
				who: "computer",
			}),
		);
	});
});

test("passes axe, off, with computers and with a pause", async () => {
	api.memory.runningNotes.get.query.mockResolvedValue(
		status({
			paused: [
				{
					device: "d-laptop",
					project: "p-invoice",
					why: "plan",
					since: NOW - DAY,
					until: NOW + DAY,
				},
			],
		}),
	);
	show();
	await card();
	await screen.findByRole("switch", { name: "Write notes on laptop" });
	await passesAxe();
});
