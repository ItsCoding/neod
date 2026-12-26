import type { MemoryImportStatus } from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { passesAxe } from "./axe-check";
import { resetChatUpload, uploadChats } from "./chat-upload";
import { NOW, project } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

const status = (
	over: Partial<MemoryImportStatus> = {},
): MemoryImportStatus => ({
	state: "idle",
	id: null,
	percent: 0,
	preview: null,
	project: null,
	report: null,
	reason: null,
	message: null,
	...over,
});
const ready = status({
	state: "ready",
	id: "up-1",
	preview: {
		source: "chatgpt",
		chats: 285,
		messages: 4000,
		firstAt: Date.parse("2025-03-02T00:00:00Z"),
		lastAt: NOW,
		attachments: 12,
		empty: 0,
		tooLarge: 0,
		otherVersions: 0,
		otherParts: 0,
	},
});

const reply = (body: object, code = 200) =>
	new Response(JSON.stringify(body), { status: code });

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	resetChatUpload();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([]);
	api.memory.imports.claudeMem.status.query.mockResolvedValue({
		computers: [],
		imported: [],
	});
	api.memory.imports.status.query.mockResolvedValue(status());
	api.memory.imports.reminder.query.mockResolvedValue({
		on: false,
		due: false,
	});
	api.memory.storage.deleteSize.query.mockResolvedValue({
		sessions: 0,
		bytes: 0,
	});
});
afterEach(() => vi.unstubAllGlobals());

const card = () => screen.findByRole("region", { name: "Web chats" });

describe("sending the file", () => {
	test("goes in parts from where neod says it is", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(reply({ id: "up-1", received: 4 }))
			.mockResolvedValueOnce(reply({ error: "no", received: 2 }, 409))
			.mockResolvedValueOnce(reply({ id: "up-1", received: 10 }));
		vi.stubGlobal("fetch", fetch);
		const started = vi.fn();
		await uploadChats(new File(["0123456789"], "x.zip"), started);
		expect(started).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls.map(([url]) => url)).toEqual([
			"/api/memory/import",
			"/api/memory/import/up-1",
			"/api/memory/import/up-1",
		]);
		expect(fetch.mock.calls[0]?.[1].headers["x-neo-total"]).toBe("10");
		expect(fetch.mock.calls[2]?.[1].headers["x-neo-offset"]).toBe("2");
	});

	test("says why neod did not take it", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(reply({ error: "one is running" }, 409)),
		);
		renderMemory("/memory/import");
		await userEvent.upload(
			await screen.findByLabelText("Export ZIP file"),
			new File(["x"], "chats.zip", { type: "application/zip" }),
		);
		expect(
			await screen.findByText("Another import is running already."),
		).toBeTruthy();
	});
});

describe("the window for where the chats belong", () => {
	test("what is in the file, the sentences, and starting", async () => {
		api.memory.imports.status.query.mockResolvedValue(ready);
		renderMemory("/memory/import");
		const dialog = await screen.findByRole("dialog", {
			name: "Import ChatGPT chats",
		});
		expect(dialog.textContent).toContain(
			"285 chats from March 2025 to December 2026.",
		);
		expect(dialog.textContent).toContain(
			"Pictures and files in them are left out (12).",
		);
		expect(dialog.textContent).toContain(
			"The Assistant can search and read these chats. What it reads goes to the model when you ask it something.",
		);
		expect(dialog.textContent).not.toContain("A computer that sends to this");
		await userEvent.selectOptions(
			within(dialog).getByRole("combobox", { name: "Where they belong" }),
			"p-invoice",
		);
		expect(dialog.textContent).toContain(
			"A computer that sends to this project will then see only what it sent itself: not these chats, not facts that no computer sent, and not the project’s name, until you give it this project.",
		);
		expect(dialog.textContent).toContain("neod deletes its copy of the ZIP");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Import 285 chats" }),
		);
		await waitFor(() =>
			expect(api.memory.imports.start.mutate).toHaveBeenCalledWith({
				id: "up-1",
				project: "p-invoice",
			}),
		);
	});

	test("closing keeps the file; cancelling drops it", async () => {
		api.memory.imports.status.query.mockResolvedValue(ready);
		renderMemory("/memory/import");
		const dialog = await screen.findByRole("dialog");
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(dialog.isConnected).toBe(false));
		expect(api.memory.imports.cancel.mutate).not.toHaveBeenCalled();
		await userEvent.click(
			within(await card()).getByRole("button", { name: "Cancel" }),
		);
		await waitFor(() =>
			expect(api.memory.imports.cancel.mutate).toHaveBeenCalled(),
		);
	});
});

describe("how it went", () => {
	test("progress with a way to stop", async () => {
		api.memory.imports.status.query.mockResolvedValue(
			status({ state: "importing", id: "up-1", percent: 40 }),
		);
		renderMemory("/memory/import");
		const region = await card();
		await waitFor(() =>
			expect(region.textContent).toContain("Importing the chats"),
		);
		expect(within(region).getByRole("button", { name: "Stop" })).toBeTruthy();
		expect(
			within(region).getByRole("button", { name: "Choose ZIP" }),
		).toHaveProperty("disabled", true);
	});

	test("the result in numbers, a refusal, and a stop", async () => {
		api.memory.imports.status.query.mockResolvedValue(
			status({
				state: "done",
				report: {
					source: "claude-web",
					added: 3,
					updated: 1,
					unchanged: 27,
					messages: 90,
					attachments: 2,
					left: { deleted: 1, old: 0, empty: 0, blocked: 0, tooLarge: 0 },
					at: NOW,
				},
			}),
		);
		renderMemory("/memory/import");
		const region = await card();
		await waitFor(() =>
			expect(region.textContent).toContain("Last import from claude.ai"),
		);
		expect(region.textContent).toContain("3 new chats, 90 messages");
		expect(region.textContent).toContain("27");
		expect(region.textContent).toContain("1 that you deleted");
		cleanup();
		api.memory.imports.status.query.mockResolvedValue(
			status({ state: "refused", message: "This is not an export." }),
		);
		renderMemory("/memory/import");
		expect(await screen.findByText("This is not an export.")).toBeTruthy();
		cleanup();
		api.memory.imports.status.query.mockResolvedValue(
			status({ state: "stopped", reason: "storage" }),
		);
		renderMemory("/memory/import");
		expect(await screen.findByText("The import stopped")).toBeTruthy();
	});

	test("what is held of a service can be removed, after asking", async () => {
		api.memory.storage.deleteSize.query.mockImplementation(
			async ({ device }) =>
				device === "import-chatgpt"
					? { sessions: 312, bytes: 4_000_000 }
					: { sessions: 0, bytes: 0 },
		);
		renderMemory("/memory/import");
		const region = await card();
		await waitFor(() =>
			expect(region.textContent).toContain("312 chats from ChatGPT"),
		);
		expect(region.textContent).not.toContain("from claude.ai");
		await userEvent.click(
			within(region).getByRole("button", { name: "Remove…" }),
		);
		expect(
			await screen.findByRole("dialog", {
				name: "Remove all chats from ChatGPT?",
			}),
		).toBeTruthy();
		expect(api.memory.storage.delete.mutate).not.toHaveBeenCalled();
	});

	test("the monthly reminder is off at first and can be switched on", async () => {
		renderMemory("/memory/import");
		const sw = await screen.findByRole("switch", {
			name: "Remind me every month",
		});
		expect(sw).toHaveProperty("checked", false);
		await userEvent.click(sw);
		await waitFor(() =>
			expect(api.memory.imports.setReminder.mutate).toHaveBeenCalledWith({
				on: true,
			}),
		);
	});
});

test("passes axe: the window over what is in the file, and the page", async () => {
	api.memory.imports.status.query.mockResolvedValue(ready);
	renderMemory("/memory/import");
	await screen.findByRole("dialog", { name: "Import ChatGPT chats" });
	await passesAxe();
	await userEvent.keyboard("{Escape}");
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	await passesAxe();
});
