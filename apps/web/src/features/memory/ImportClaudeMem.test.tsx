import type { MemoryClaudeMem } from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { computer, NOW, part, project } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
const confirmed = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => {
		confirmed();
		return run();
	},
}));

const YES = "00000000-0000-4000-8000-000000000001";
const OPEN = "00000000-0000-4000-8000-000000000002";

type Of = MemoryClaudeMem["computers"][number];
const of = (over: Partial<Of> = {}): Of => ({
	device: "d-laptop",
	found: { total: 15087, folders: [], unfiled: 0 },
	on: false,
	showNames: false,
	names: [],
	skip: [],
	folders: [
		{ localId: YES, project: "p-invoice", answer: "yes" },
		{ localId: OPEN, project: "p-club", answer: null },
	],
	progress: null,
	...over,
});
const status = (
	computers: Of[] = [of()],
	imported: MemoryClaudeMem["imported"] = [],
): MemoryClaudeMem => ({ computers, imported });

const progress = (over: object = {}) => ({
	done: 3400,
	total: 10430,
	leftKind: 0,
	leftEmpty: 0,
	added: 0,
	known: 0,
	deleted: 0,
	old: 0,
	refused: 0,
	at: NOW,
	...over,
});

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([
		project(),
		project({
			id: "p-club",
			name: "club-website",
			computers: [part({ answer: null })],
		}),
	]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.imports.claudeMem.status.query.mockResolvedValue(status());
});

const card = () => screen.findByRole("region", { name: "claude-mem" });
const openDialog = async () => {
	await userEvent.click(
		await within(await card()).findByRole("button", { name: "Import…" }),
	);
	return screen.findByRole("dialog");
};

describe("importing claude-mem", () => {
	test("says when no computer has it, and when it cannot be read", async () => {
		api.memory.imports.claudeMem.status.query.mockResolvedValue(status([]));
		renderMemory("/memory/import");
		expect(
			await screen.findByText(/has not found claude-mem on a computer/),
		).toBeTruthy();
		cleanup();
		api.memory.imports.claudeMem.status.query.mockRejectedValue(
			new Error("boom"),
		);
		renderMemory("/memory/import");
		expect(
			await screen.findByText("claude-mem’s import cannot be read"),
		).toBeTruthy();
	});

	test("the window: only projects answered Yes can be ticked, and starting asks", async () => {
		renderMemory("/memory/import");
		const dialog = await openDialog();
		const yes = within(dialog).getByRole("checkbox", { name: /invoice-tool/ });
		expect(yes).toHaveProperty("checked", true);
		const open = within(dialog).getByRole("checkbox", {
			name: /club-website/,
		});
		expect(open).toHaveProperty("disabled", true);
		expect(dialog.textContent).toContain(
			"open Claude Code in its folder first and answer Yes",
		);
		expect(dialog.textContent).toContain("older notes of that folder stay");
		expect(dialog.textContent).not.toContain("is gone");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Import" }),
		);
		await waitFor(() =>
			expect(api.memory.imports.claudeMem.start.mutate).toHaveBeenCalledWith({
				device: "d-laptop",
				names: [],
				skip: [],
			}),
		);
		expect(confirmed).toHaveBeenCalled();
	});

	test("an unticked project is skipped by its folders; nothing chosen, nothing to import", async () => {
		renderMemory("/memory/import");
		const dialog = await openDialog();
		await userEvent.click(
			within(dialog).getByRole("checkbox", { name: /invoice-tool/ }),
		);
		expect(
			within(dialog).getByRole("button", { name: "Import" }),
		).toHaveProperty("disabled", true);
	});

	test("names are asked for first, then given a place", async () => {
		api.memory.imports.claudeMem.status.query.mockResolvedValue(status());
		renderMemory("/memory/import");
		const dialog = await openDialog();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Show names" }),
		);
		await waitFor(() =>
			expect(
				api.memory.imports.claudeMem.showNames.mutate,
			).toHaveBeenCalledWith({ device: "d-laptop" }),
		);
		cleanup();
		api.memory.imports.claudeMem.status.query.mockResolvedValue(
			status([
				of({
					showNames: true,
					found: {
						total: 15087,
						folders: [],
						unfiled: 2,
						names: [
							{ name: "<b>weather</b>", notes: 1753 },
							{ name: "old-pump", notes: 2 },
						],
					},
				}),
			]),
		);
		renderMemory("/memory/import");
		const next = await openDialog();
		expect(next.textContent).toContain("<b>weather</b>");
		expect(next.querySelector("b b")).toBeNull();
		expect(next.textContent).toContain(
			"Claude Code no longer has the conversations these came from",
		);
		await userEvent.selectOptions(
			within(next).getByRole("combobox", {
				name: "Project in neod for <b>weather</b>",
			}),
			"own",
		);
		await userEvent.click(within(next).getByRole("button", { name: "Import" }));
		await waitFor(() =>
			expect(api.memory.imports.claudeMem.start.mutate).toHaveBeenCalledWith({
				device: "d-laptop",
				names: [{ name: "<b>weather</b>", project: null }],
				skip: [],
			}),
		);
	});

	test("how far it is, with a way to stop", async () => {
		api.memory.imports.claudeMem.status.query.mockResolvedValue(
			status([of({ on: true, progress: progress() })]),
		);
		renderMemory("/memory/import");
		const region = await card();
		await waitFor(() =>
			expect(region.textContent).toContain("3,400 of 10,430 notes"),
		);
		expect(region.textContent).toContain("You can close this page.");
		await userEvent.click(within(region).getByRole("button", { name: "Stop" }));
		await waitFor(() =>
			expect(api.memory.imports.claudeMem.stop.mutate).toHaveBeenCalledWith({
				device: "d-laptop",
			}),
		);
		expect(screen.queryByText("claude-mem is imported")).toBeNull();
	});

	test("the end: what came in and why the rest did not, and removing it all", async () => {
		api.memory.imports.claudeMem.status.query.mockResolvedValue(
			status(
				[
					of({
						on: true,
						progress: progress({
							done: 10430,
							leftKind: 71,
							known: 163,
							leftUnsafe: 1,
						}),
					}),
				],
				[{ project: "p-invoice", notes: 10196, summaries: 88 }],
			),
		);
		api.memory.imports.claudeMem.remove.mutate.mockResolvedValue({
			removed: 10284,
		});
		renderMemory("/memory/import");
		expect(await screen.findByText("claude-mem is imported")).toBeTruthy();
		const region = await card();
		expect(region.textContent).toContain(
			"10,196 notes and 88 session summaries",
		);
		expect(region.textContent).toContain("163");
		expect(region.textContent).toContain(
			"71 about how you work, 1 reading like a permission",
		);
		await userEvent.click(
			within(region).getByRole("button", { name: "Remove…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			"A later import does not bring them back.",
		);
		expect(api.memory.imports.claudeMem.remove.mutate).not.toHaveBeenCalled();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Remove" }),
		);
		await waitFor(() =>
			expect(api.memory.imports.claudeMem.remove.mutate).toHaveBeenCalled(),
		);
		expect(confirmed).toHaveBeenCalled();
	});
});
