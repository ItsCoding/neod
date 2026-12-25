import { MEMORY_TIMELINE_DEFAULTS } from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { computer } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.agentFiles.rights.query.mockResolvedValue({
		assistant: true,
		computers: [],
	});
	api.memory.storage.get.query.mockResolvedValue({
		sessions: 3,
		projects: 1,
		bytes: 240_000_000,
		indexBytes: 0,
		freeBytes: 212_000_000_000,
		nasFolder: null,
		settings: { keepMonths: 12, location: "disk" },
		move: null,
		rebuildPercent: null,
		index: {
			model: { state: "ready", doneBytes: 0, totalBytes: 0 },
			rowsLeft: 0,
			meaningLeft: 0,
			meaningTotal: 0,
			secondsLeft: null,
			paused: null,
			setAside: 0,
		},
		exportPercent: null,
	});
	api.memory.timeline.settings.query.mockResolvedValue(
		MEMORY_TIMELINE_DEFAULTS,
	);
	api.memory.timeline.setSettings.mutate.mockResolvedValue(undefined);
	api.memory.usage.countNo.query.mockResolvedValue({ on: true });
	api.memory.usage.setCountNo.mutate.mockResolvedValue(undefined);
	api.memory.usage.deleteCounts.mutate.mockResolvedValue(undefined);
});

const card = (name: string) => screen.findByRole("region", { name });
const saved = async (next: object) =>
	waitFor(() =>
		expect(api.memory.timeline.setSettings.mutate).toHaveBeenLastCalledWith({
			...MEMORY_TIMELINE_DEFAULTS,
			...next,
		}),
	);

describe("the settings of timeline and usage", () => {
	test("each switch and choice is saved at once", async () => {
		renderMemory("/memory/storage");
		const user = userEvent.setup();
		const timeline = await card("Timeline");
		await user.click(
			within(timeline).getByRole("switch", {
				name: "Commits, changed lines and branches",
			}),
		);
		await saved({
			collect: { ...MEMORY_TIMELINE_DEFAULTS.collect, git: false },
		});
		await user.selectOptions(
			within(timeline).getByRole("combobox", { name: "A day ends at" }),
			"04:00",
		);
		await saved({ dayEnds: 4 });
		const usage = await card("Usage");
		await user.click(
			within(usage).getByRole("switch", { name: "From laptop" }),
		);
		await saved({
			collect: {
				...MEMORY_TIMELINE_DEFAULTS.collect,
				usageOff: ["d-laptop"],
			},
		});
		await user.selectOptions(
			within(usage).getByRole("combobox", { name: "Tell me" }),
			"From 90 % used",
		);
		await saved({ warn: "90" });
	});

	test("says what stays and what goes", async () => {
		renderMemory("/memory/storage");
		const keep = await card("Keeping and deleting");
		expect(keep.textContent).toContain("kept without a time limit");
		expect(keep.textContent).toContain(
			"also takes it out of the timeline and out of usage",
		);
	});

	test("counting No folders off works at once, then asks about what was counted", async () => {
		renderMemory("/memory/storage");
		const user = userEvent.setup();
		const usage = await card("Usage");
		const count = await within(usage).findByRole("switch", {
			name: "Count tokens of folders you answered No",
		});
		expect(usage.textContent).toContain(
			"Sums per hour and model of each computer. No folder, no name, no path, no content. Folders you have not answered send no counts.",
		);
		expect((count as HTMLInputElement).checked).toBe(true);
		await user.click(count);
		expect(api.memory.usage.setCountNo.mutate).toHaveBeenCalledWith({
			on: false,
		});
		const asked = await screen.findByRole("dialog");
		expect(asked.textContent).toContain(
			"Counting has stopped. Delete what was counted?",
		);
		await user.click(
			within(asked).getByRole("button", { name: "Delete the counts" }),
		);
		await waitFor(() =>
			expect(api.memory.usage.deleteCounts.mutate).toHaveBeenCalled(),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	test("keeping the counts deletes nothing", async () => {
		renderMemory("/memory/storage");
		const user = userEvent.setup();
		const usage = await card("Usage");
		await user.click(
			await within(usage).findByRole("switch", {
				name: "Count tokens of folders you answered No",
			}),
		);
		await user.click(await screen.findByRole("button", { name: "Keep them" }));
		expect(api.memory.usage.deleteCounts.mutate).not.toHaveBeenCalled();
	});
});
