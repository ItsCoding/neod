import { NEEDS_RETENTION } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { OPUS_NOTE } from "@/features/assistant/autonomy";
import { mockViewport } from "@/test/media";
import { drawStatus, storageInfo } from "./facts-fixtures";
import { computer, project } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const confirmed = vi.hoisted(() => vi.fn());
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => confirmed,
}));

const off = drawStatus({
	state: "off",
	settings: {
		on: false,
		model: "claude-sonnet-5-6",
		limitUsd: 10,
		chats: true,
	},
	since: null,
	lastAt: null,
	waiting: 0,
});

const dialog = () => screen.findByRole("dialog");
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const toggle = () =>
	screen.findByRole("switch", { name: "Draw facts from conversations" });

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	confirmed.mockImplementation((run: () => Promise<unknown>) => run());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.receiving.state.query.mockResolvedValue({
		open: true,
		reason: null,
	});
	api.memory.draw.status.query.mockResolvedValue(off);
	api.memory.storage.get.query.mockResolvedValue(storageInfo());
});

describe("Draw facts", () => {
	test("says beside Opus, and only there, what Anthropic keeps", async () => {
		api.memory.draw.status.query.mockResolvedValue(
			drawStatus({
				...off,
				settings: { ...off.settings, model: "claude-opus-5-6" },
			}),
		);
		renderMemory("/memory/storage");
		expect(await screen.findByText(OPUS_NOTE)).toBeTruthy();
	});

	test("says beside Opus that it was refused for data retention, and what to do", async () => {
		api.memory.draw.status.query.mockResolvedValue(
			drawStatus({
				state: "retention",
				settings: { ...off.settings, on: true, model: "claude-opus-5-6" },
			}),
		);
		renderMemory("/memory/storage");
		expect(await screen.findByText(NEEDS_RETENTION)).toBeTruthy();
		expect(screen.queryByText(OPUS_NOTE)).toBeNull();
	});

	test("says nothing of it beside Sonnet", async () => {
		renderMemory("/memory/storage");
		await toggle();
		expect(screen.queryByText(OPUS_NOTE)).toBeNull();
	});

	test("names Anthropic, the key and the limit before it can be switched on", async () => {
		renderMemory("/memory/storage");
		const sw = (await toggle()) as HTMLInputElement;
		expect(sw.checked).toBe(false);
		expect(
			screen.getByText(/neod sends a conversation to Anthropic/),
		).toBeTruthy();
		expect(screen.getByText(/Assistant key and you pay/)).toBeTruthy();
		expect(
			screen.getByRole("combobox", { name: "Monthly limit" }),
		).toBeTruthy();
		await userEvent.click(sw);
		const box = await dialog();
		expect(box.textContent).toContain("to Anthropic");
		expect(box.textContent).toContain("at most $10.00 a month");
		expect(box.textContent).toContain(
			"This includes folders you already answered Yes.",
		);
		// nothing is switched on by the click alone
		expect(api.memory.draw.set.mutate).not.toHaveBeenCalled();
		api.memory.draw.set.mutate.mockResolvedValue(drawStatus());
		await userEvent.click(
			within(box).getByRole("button", { name: "Switch on" }),
		);
		await waitFor(() =>
			expect(api.memory.draw.set.mutate).toHaveBeenCalledWith({
				on: true,
				model: "claude-sonnet-5-6",
				limitUsd: 10,
				chats: true,
			}),
		);
		expect(confirmed).toHaveBeenCalled();
	});

	test("Cancel leaves it off", async () => {
		renderMemory("/memory/storage");
		await userEvent.click(await toggle());
		await userEvent.click(
			within(await dialog()).getByRole("button", { name: "Cancel" }),
		);
		expect(api.memory.draw.set.mutate).not.toHaveBeenCalled();
		expect(((await toggle()) as HTMLInputElement).checked).toBe(false);
	});

	test("without a key it cannot be switched on", async () => {
		api.memory.draw.status.query.mockResolvedValue({
			...off,
			state: "no-key",
			key: false,
		});
		renderMemory("/memory/storage");
		expect(((await toggle()) as HTMLInputElement).disabled).toBe(true);
		expect(screen.getByText("No key for the Assistant")).toBeTruthy();
	});

	test("on: shows the estimate, what waits and older conversations", async () => {
		api.memory.draw.status.query.mockResolvedValue(
			drawStatus({
				setAside: 2,
				older: [{ project: "p-invoice", sessions: 33, queued: 0 }],
			}),
		);
		api.memory.draw.older.mutate.mockResolvedValue({ sessions: 33 });
		api.memory.draw.estimate.query.mockResolvedValue({
			sessions: 33,
			estimatedUsd: 3.2,
			atMostUsd: 9.4,
		});
		api.memory.draw.retry.mutate.mockResolvedValue(undefined);
		renderMemory("/memory/storage");
		expect(await screen.findByText(/about \$1\.84 of \$10\.00/)).toBeTruthy();
		expect(screen.getByText("Estimate")).toBeTruthy();
		expect(screen.getByText(/2 sessions, set aside/)).toBeTruthy();
		await userEvent.click(await button("Try again"));
		expect(api.memory.draw.retry.mutate).toHaveBeenCalled();
		await userEvent.click(await button("Draw…"));
		const box = await dialog();
		await waitFor(() =>
			expect(box.textContent).toContain("33 sessions, about $3 to $9"),
		);
		expect(api.memory.draw.estimate.query).toHaveBeenCalledWith({
			project: "p-invoice",
		});
		await userEvent.click(
			within(box).getByRole("button", { name: "Draw 33 sessions" }),
		);
		await waitFor(() =>
			expect(api.memory.draw.older.mutate).toHaveBeenCalledWith({
				project: "p-invoice",
			}),
		);
	});

	test("switching off needs no question", async () => {
		api.memory.draw.status.query.mockResolvedValue(drawStatus());
		api.memory.draw.set.mutate.mockResolvedValue(off);
		renderMemory("/memory/storage");
		await userEvent.click(await toggle());
		await waitFor(() =>
			expect(api.memory.draw.set.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ on: false }),
			),
		);
	});
});
