import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { passesAxe } from "./axe-check";
import { computer, DAY, NOW, project } from "./fixtures";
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

const held = (answer: "no" | "facts" = "no") =>
	computer({
		heldBack: [{ project: "p-invoice", answer, at: NOW - 40 * DAY }],
	});

const connection = (
	id: string,
	name: string,
	removedAt: number | null = null,
) => ({
	id,
	name,
	createdAt: NOW - 80 * DAY,
	removedAt,
});

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.agentFiles.rights.query.mockResolvedValue({
		assistant: true,
		computers: [],
	});
	api.memory.computers.links.query.mockResolvedValue({
		computers: [
			connection("d-laptop", "laptop"),
			connection("d-old", "laptop", NOW - DAY),
			connection("d-tower", "tower"),
		],
		same: [],
	});
	api.memory.computers.preview.query.mockResolvedValue([]);
});

const card = () => screen.findByRole("region", { name: "laptop" });

describe("the same computer as", () => {
	test("says what is held back before the click, and asks for no password", async () => {
		api.memory.computers.preview.query.mockResolvedValue([
			{ project: "p-invoice", device: "d-laptop", from: "all", to: "nothing" },
		]);
		renderMemory("/memory/computers");
		await userEvent.click(
			await within(await card()).findByRole("button", {
				name: "Same computer as…",
			}),
		);
		const dialog = await screen.findByRole("dialog");
		const go = within(dialog).getByRole("button", {
			name: "They are the same",
		});
		expect(go).toHaveProperty("disabled", true);
		expect(api.memory.computers.preview.query).not.toHaveBeenCalled();
		const select = within(dialog).getByRole("combobox", {
			name: "The same computer as",
		});
		expect(select.textContent).toContain("laptop (added");
		expect(select.textContent).toContain("removed)");
		await userEvent.selectOptions(select, "d-tower");
		await waitFor(() =>
			expect(dialog.textContent).toContain(
				"invoice-tool: not searched, read or told to Claude Code, and nothing new is taken.",
			),
		);
		expect(api.memory.computers.same.mutate).not.toHaveBeenCalled();
		await userEvent.click(go);
		await waitFor(() =>
			expect(api.memory.computers.same.mutate).toHaveBeenCalledWith({
				device: "d-laptop",
				as: "d-tower",
			}),
		);
		expect(confirmed).not.toHaveBeenCalled();
	});

	test("shows a link with its undo, which says what comes back and asks", async () => {
		api.memory.computers.links.query.mockResolvedValue({
			computers: [
				connection("d-laptop", "laptop"),
				connection("d-tower", "tower"),
			],
			same: [{ device: "d-tower", as: "d-laptop" }],
		});
		api.memory.computers.preview.query.mockResolvedValue([
			{ project: "p-invoice", device: "d-laptop", from: "nothing", to: "all" },
		]);
		renderMemory("/memory/computers");
		const region = await card();
		// a row of the card's list like the others: the words in the column of labels
		const label = await within(region).findByText("The same computer as", {
			selector: "dt",
		});
		expect(label.nextElementSibling?.tagName).toBe("DD");
		expect(label.nextElementSibling?.textContent).toContain("tower");
		await userEvent.click(
			within(region).getByRole("button", { name: "Not the same" }),
		);
		const dialog = await screen.findByRole("dialog");
		await waitFor(() =>
			expect(dialog.textContent).toContain(
				"used again: Claude Code can search and read it",
			),
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Not the same" }),
		);
		await waitFor(() =>
			expect(api.memory.computers.notSame.mutate).toHaveBeenCalledWith({
				device: "d-laptop",
				as: "d-tower",
			}),
		);
		expect(confirmed).toHaveBeenCalledTimes(1);
	});
});

describe("held back until the owner confirms", () => {
	test("one plain line with the day, and the button beside it", async () => {
		api.memory.computers.list.query.mockResolvedValue([held()]);
		api.memory.computers.preview.query.mockResolvedValue([
			{ project: "p-invoice", device: "d-old", from: "nothing", to: "all" },
		]);
		renderMemory("/memory/computers");
		const region = await card();
		expect(region.textContent).toContain(
			"The same computer said No to invoice-tool over another connection on",
		);
		expect(region.textContent).toContain("so nothing of its Yes is taken.");
		await userEvent.click(
			within(region).getByRole("button", { name: "Count the answer of now" }),
		);
		const dialog = await screen.findByRole("dialog");
		await waitFor(() => expect(dialog.textContent).toContain("laptop (added"));
		expect(dialog.textContent).toContain("until this computer says No again.");
		expect(dialog.textContent).toContain("laptop says Yes to invoice-tool.");
		expect(dialog.textContent).toContain("stays on it.");
		await userEvent.click(
			within(dialog).getByRole("button", {
				name: "Count the answer of now",
			}),
		);
		await waitFor(() =>
			expect(api.memory.computers.countNow.mutate).toHaveBeenCalledWith({
				device: "d-laptop",
				project: "p-invoice",
			}),
		);
		expect(confirmed).toHaveBeenCalledTimes(1);
	});

	test("a refusal of neod is shown and nothing is counted", async () => {
		api.memory.computers.list.query.mockResolvedValue([held("facts")]);
		api.memory.computers.preview.query.mockRejectedValue(
			new Error("This computer has not answered for the project"),
		);
		renderMemory("/memory/computers");
		await userEvent.click(
			within(await card()).getByRole("button", {
				name: "Count the answer of now",
			}),
		);
		const dialog = await screen.findByRole("dialog");
		await waitFor(() =>
			expect(dialog.textContent).toContain("has not answered for the project"),
		);
		expect(
			within(dialog).getByRole("button", { name: "Count the answer of now" }),
		).toHaveProperty("disabled", true);
	});

	test("after a later No, neod refuses and the window says the way on", async () => {
		api.memory.computers.list.query.mockResolvedValue([held()]);
		api.memory.computers.preview.query.mockRejectedValue(
			new Error("This computer said No after that answer"),
		);
		renderMemory("/memory/computers");
		await userEvent.click(
			within(await card()).getByRole("button", {
				name: "Count the answer of now",
			}),
		);
		await waitFor(async () =>
			expect((await screen.findByRole("dialog")).textContent).toContain(
				"Give the answer of this computer again",
			),
		);
	});

	test("no line where nothing is held back", async () => {
		renderMemory("/memory/computers");
		await card();
		expect(
			screen.queryByRole("button", { name: "Count the answer of now" }),
		).toBeNull();
	});

	test("under No on all computers: its own line, no button to count, a way to that project", async () => {
		api.memory.projects.list.query.mockResolvedValue([
			project(),
			project({ id: "p-old", name: "old-shed", blocked: true }),
		]);
		api.memory.computers.list.query.mockResolvedValue([
			computer({ heldBack: [{ project: "p-invoice", answer: "blocked" }] }),
		]);
		renderMemory("/memory/computers");
		const region = await card();
		await waitFor(() =>
			expect(region.textContent).toContain(
				"A project of this computer is under No on all computers, so nothing of its Yes to invoice-tool is taken until that is lifted.",
			),
		);
		expect(
			(
				await within(region).findByRole("link", { name: "Open old-shed" })
			).getAttribute("href"),
		).toBe("/memory/projects/p-old");
		expect(
			within(region).queryByRole("button", {
				name: "Count the answer of now",
			}),
		).toBeNull();
		expect(region.textContent).not.toContain("1970");
	});

	test("with several projects under No, the way is the list", async () => {
		api.memory.projects.list.query.mockResolvedValue([
			project(),
			project({ id: "p-old", name: "old-shed", blocked: true }),
			project({ id: "p-new", name: "new-shed", blocked: true }),
		]);
		api.memory.computers.list.query.mockResolvedValue([
			computer({ heldBack: [{ project: "p-invoice", answer: "blocked" }] }),
		]);
		renderMemory("/memory/computers");
		expect(
			(
				await within(await card()).findByRole("link", {
					name: "Open Projects",
				})
			).getAttribute("href"),
		).toBe("/memory/projects");
	});
});

test("passes axe: held lines and the window that counts an answer", async () => {
	api.memory.projects.list.query.mockResolvedValue([
		project(),
		project({ id: "p-old", name: "old-shed", blocked: true }),
	]);
	api.memory.computers.list.query.mockResolvedValue([
		computer({
			heldBack: [
				{ project: "p-invoice", answer: "no", at: NOW - 40 * DAY },
				{ project: "p-club", answer: "blocked" },
			],
		}),
	]);
	renderMemory("/memory/computers");
	const region = await card();
	await within(region).findByRole("link", { name: "Open old-shed" });
	await passesAxe();
	await userEvent.click(
		within(region).getByRole("button", { name: "Count the answer of now" }),
	);
	await screen.findByRole("dialog");
	await passesAxe();
});
