import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { agentFile, agentFolder, computer } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const confirmed = vi.hoisted(() => vi.fn());
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => confirmed,
}));

const typed = agentFile({
	name: "shopping.txt",
	by: null,
	computer: null,
	project: null,
	session: null,
	size: 100,
});
const chat = agentFile({
	name: "summary.md",
	by: "assistant",
	computer: null,
	project: null,
	session: null,
	size: 300,
});

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	confirmed.mockImplementation((run: () => Promise<unknown>) => run());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.agentFiles.list.query.mockResolvedValue(
		agentFolder({ files: [agentFile(), chat, typed], bytes: 2448 }),
	);
	api.memory.agentFiles.rights.query.mockResolvedValue({
		assistant: true,
		computers: [{ id: "d-laptop", name: "laptop", allowed: false }],
	});
});

const open = async (name: string) => {
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name }));
	return { user, dialog: await screen.findByRole("dialog") };
};

describe("Agent files", () => {
	test("says who put each file there, and that agents read it", async () => {
		renderMemory("/memory/files");
		expect(await screen.findByText("Claude Code on laptop")).toBeTruthy();
		expect(screen.getByText("Assistant")).toBeTruthy();
		expect(screen.getByText("You")).toBeTruthy();
		expect(screen.getByText("invoice-tool · PDF export")).toBeTruthy();
		expect(screen.getByText(/^3 files, /)).toBeTruthy();
		expect(screen.getByText(/Do not put passwords or keys here/)).toBeTruthy();
		expect(screen.getByText(/None of your backups holds it/)).toBeTruthy();
	});

	test("HTML is shown as text", async () => {
		const html = '<img src="x" onerror="alert(1)"><script>alert(2)</script>';
		api.memory.agentFiles.read.query.mockResolvedValue({ text: html });
		renderMemory("/memory/files");
		const { dialog } = await open("plan.md");
		expect(await within(dialog).findByText(html)).toBeTruthy();
		expect(
			dialog.querySelector("img, script, iframe, a[href^=data]"),
		).toBeNull();
		expect(within(dialog).getByText(/Shown as plain text/)).toBeTruthy();
		expect(api.memory.agentFiles.read.query).toHaveBeenCalledWith({
			name: "plan.md",
		});
	});

	test("a long file shows the rest on request", async () => {
		api.memory.agentFiles.read.query
			.mockResolvedValueOnce({ text: "first part, ", next: 12 })
			.mockResolvedValueOnce({ text: "second part" });
		renderMemory("/memory/files");
		const { user, dialog } = await open("plan.md");
		await user.click(
			await within(dialog).findByRole("button", { name: "Show more" }),
		);
		expect(
			await within(dialog).findByText("first part, second part"),
		).toBeTruthy();
		expect(api.memory.agentFiles.read.query).toHaveBeenLastCalledWith({
			name: "plan.md",
			offset: 12,
		});
	});

	test("too large and not text are said, not shown", async () => {
		api.memory.agentFiles.read.query.mockResolvedValueOnce({ tooLarge: true });
		renderMemory("/memory/files");
		const first = await open("plan.md");
		expect(
			await within(first.dialog).findByText("Too large to preview"),
		).toBeTruthy();
		await first.user.keyboard("{Escape}");
		api.memory.agentFiles.read.query.mockResolvedValueOnce({ binary: true });
		const second = await open("shopping.txt");
		expect(
			await within(second.dialog).findByText(
				"No preview for this kind of file",
			),
		).toBeTruthy();
	});

	test("delete asks first", async () => {
		api.memory.agentFiles.read.query.mockResolvedValue({ text: "x" });
		api.memory.agentFiles.delete.mutate.mockResolvedValue(undefined);
		renderMemory("/memory/files");
		const { user, dialog } = await open("plan.md");
		await user.click(within(dialog).getByRole("button", { name: "Delete…" }));
		expect(await screen.findByText("Delete plan.md?")).toBeTruthy();
		expect(screen.getByText(/removed after 30 days/)).toBeTruthy();
		expect(api.memory.agentFiles.delete.mutate).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Move to Trash" }));
		await waitFor(() =>
			expect(api.memory.agentFiles.delete.mutate).toHaveBeenCalledWith({
				name: "plan.md",
			}),
		);
	});

	test("an empty folder, and a folder that is in the way", async () => {
		api.memory.agentFiles.list.query.mockResolvedValue(
			agentFolder({ files: [], bytes: 0, backedUp: true }),
		);
		renderMemory("/memory/files");
		expect(await screen.findByText("Nothing here yet")).toBeTruthy();
		cleanup();
		api.memory.agentFiles.list.query.mockResolvedValue(
			agentFolder({ blocked: true, files: [], bytes: 0 }),
		);
		renderMemory("/memory/files");
		expect(await screen.findByText(/is a file or a link/)).toBeTruthy();
	});
});

describe("earlier versions", () => {
	const older = {
		id: "0f4f2a0c-8d4e-4c58-9a57-2f6b2f0b0a11",
		by: null,
		computer: null,
		at: 1_800_000_000_000,
		size: 17,
	};

	test("are listed with who and when, shown as text, and can be gone back to", async () => {
		api.memory.agentFiles.read.query.mockResolvedValue({ text: "now" });
		api.memory.agentFiles.versions.query.mockResolvedValue([older]);
		api.memory.agentFiles.readVersion.query.mockResolvedValue({
			text: "<b>as it was</b>",
		});
		api.memory.agentFiles.restore.mutate.mockResolvedValue(undefined);
		renderMemory("/memory/files");
		const { user, dialog } = await open("plan.md");
		expect(await within(dialog).findByText("Earlier versions")).toBeTruthy();
		expect(within(dialog).getByText(/^You ·/)).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Show" }));
		expect(await within(dialog).findByText("<b>as it was</b>")).toBeTruthy();
		expect(dialog.querySelector("pre b")).toBeNull();
		await user.click(
			within(dialog).getByRole("button", { name: "Go back to this" }),
		);
		await waitFor(() =>
			expect(api.memory.agentFiles.restore.mutate).toHaveBeenCalledWith({
				name: "plan.md",
				id: older.id,
			}),
		);
	});

	test("a file without any says nothing of versions", async () => {
		api.memory.agentFiles.read.query.mockResolvedValue({ text: "now" });
		api.memory.agentFiles.versions.query.mockResolvedValue([]);
		renderMemory("/memory/files");
		const { dialog } = await open("plan.md");
		expect(await within(dialog).findByText("now")).toBeTruthy();
		expect(within(dialog).queryByText("Earlier versions")).toBeNull();
	});
});

describe("who may use Agent files", () => {
	test("a computer is switched on through the password step", async () => {
		api.memory.agentFiles.setComputer.mutate.mockResolvedValue(undefined);
		renderMemory("/memory/computers");
		const user = userEvent.setup();
		await user.click(
			await screen.findByRole("switch", {
				name: "Claude Code on laptop may read and write",
			}),
		);
		await waitFor(() =>
			expect(api.memory.agentFiles.setComputer.mutate).toHaveBeenCalledWith({
				device: "d-laptop",
				allowed: true,
			}),
		);
		expect(confirmed).toHaveBeenCalled();
	});
});
