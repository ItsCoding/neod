import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { drawStatus } from "./facts-fixtures";
import {
	agentFile,
	agentFolder,
	computer,
	conversation,
	DAY,
	NOW,
	part,
	project,
	row,
} from "./fixtures";
import { resetSearch, setSearch } from "./search-store";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
// the password step is the shared one; here it is enough to see that a call goes through it
const confirmed = vi.hoisted(() => vi.fn());
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => confirmed,
}));

const laptop = computer();
const work = computer({
	id: "d-work",
	name: "work-laptop",
	platform: "darwin",
	lastSeenAt: NOW - 3 * DAY,
	waiting: 12,
	sends: [],
	sessions: 1,
});
const garden = project({
	id: "p-garden",
	name: "garden-planner",
	repository: null,
	computers: [
		part({ answer: null, folder: null, sessions: 0, bytes: 0, older: null }),
	],
	sessions: 0,
	bytes: 0,
	lastAt: null,
	latest: [],
});
const invoice = project();

const page = (matches: number[]) => ({
	conversations:
		matches.length === 0
			? []
			: [
					{
						session: "s-pdf",
						title: "PDF export <script>alert(1)</script>",
						project: "p-invoice",
						device: "d-laptop",
						at: NOW - DAY,
						best: {
							address: `s-pdf/${matches[0]}`,
							kind: "message" as const,
							text: "the pdf cuts off the last line",
							marks: [[4, 7]] as [number, number][],
						},
						more: matches.slice(1).map((n) => ({
							address: `s-pdf/${n}`,
							kind: "command" as const,
							text: "pnpm test\n  pdf.test.ts",
							marks: [] as [number, number][],
						})),
					},
				],
	rebuilding: false,
});

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	resetSearch();
	Object.assign(api, makeApi());
	confirmed.mockImplementation((run: () => Promise<unknown>) => run());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.agentFiles.rights.query.mockResolvedValue({
		assistant: true,
		computers: [],
	});
	api.memory.overview.query.mockResolvedValue({
		sessions: 3,
		projects: 1,
		computers: 2,
		bytes: 5_000_000,
		oldestAt: Date.parse("2026-01-14T12:00:00Z"),
		waiting: [],
		keepOrDelete: [],
	});
	api.memory.projects.list.query.mockResolvedValue([garden, invoice]);
	api.memory.projects.get.query.mockResolvedValue(invoice);
	api.memory.computers.list.query.mockResolvedValue([laptop, work]);
	api.memory.receiving.state.query.mockResolvedValue({
		open: true,
		reason: null,
	});
	api.memory.storage.get.query.mockResolvedValue(storage());
	api.memory.search.mutate.mockResolvedValue(page([9, 3]));
});

const storage = (over = {}) => ({
	sessions: 3,
	projects: 1,
	bytes: 240_000_000,
	indexBytes: 0,
	freeBytes: 212_000_000_000,
	nasFolder: "share neod, folder neo-host/memory",
	settings: { keepMonths: 12, location: "disk" as const },
	move: null,
	rebuildPercent: null,
	index: {
		model: { state: "ready" as const, doneBytes: 0, totalBytes: 0 },
		rowsLeft: 0,
		meaningLeft: 0,
		meaningTotal: 0,
		secondsLeft: null,
		paused: null,
		setAside: 0,
	},
	exportPercent: null,
	...over,
});

const dialog = () => screen.findByRole("dialog");
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const text = (content: string | RegExp) => screen.findByText(content);

describe("search", () => {
	test("just switched on: nothing has arrived", async () => {
		api.memory.overview.query.mockResolvedValue({
			sessions: 0,
			projects: 0,
			computers: 0,
			bytes: 0,
			oldestAt: null,
			waiting: [],
			keepOrDelete: [],
		});
		renderMemory("/memory");
		expect(await text("Memory is on. Nothing has arrived yet.")).toBeDefined();
		expect(await button("Add a computer")).toBeDefined();
	});

	test("nothing typed: what there is, and examples that fill the field", async () => {
		const user = userEvent.setup();
		renderMemory("/memory");
		expect(await text("Search your conversations")).toBeDefined();
		expect(
			await text(/^3 sessions from 2 computers in 1 project, the oldest from/),
		).toBeDefined();
		await user.click(await button("caddy reload"));
		const field = screen.getByRole<HTMLInputElement>("searchbox", {
			name: "Search everything",
		});
		expect(field.value).toBe("caddy reload");
		await waitFor(() =>
			expect(api.memory.search.mutate).toHaveBeenCalledWith({
				q: "caddy reload",
			}),
		);
	});

	test("one row per conversation, the others below it, and nothing typed in the address", async () => {
		const user = userEvent.setup();
		const { router, container } = renderMemory("/memory");
		await user.type(await screen.findByRole("searchbox"), "pdf");
		expect(await text("2 matches in 1 conversation")).toBeDefined();
		expect(router.state.location.href).toBe("/memory");
		const hits = container.querySelectorAll(".mm-hit");
		expect(hits).toHaveLength(1);
		expect(hits[0]?.getAttribute("href")).toBe("/memory/c/s-pdf/9");
		// text of a conversation stays text
		expect(container.querySelector("script")).toBeNull();
		expect(hits[0]?.textContent).toContain("<script>alert(1)</script>");
		expect(hits[0]?.querySelector("mark")?.textContent).toBe("pdf");
		expect(screen.queryByText("Similar meaning")).toBeNull();
		await user.click(await button("1 more here"));
		expect(container.querySelector(".mm-sub")?.getAttribute("href")).toBe(
			"/memory/c/s-pdf/3",
		);
		expect(container.querySelector(".mm-sub")?.textContent).toContain(
			"pnpm test  ·  pdf.test.ts",
		);
		// no marked word: found by its meaning
		expect(screen.getByText("Similar meaning")).toBeDefined();
	});

	test("a filter is sent with the search and can be cleared", async () => {
		const user = userEvent.setup();
		setSearch({ q: "pdf" });
		renderMemory("/memory");
		await user.click(await button("All projects"));
		await user.click(
			await screen.findByRole("menuitem", { name: /invoice-tool/ }),
		);
		await waitFor(() =>
			expect(api.memory.search.mutate).toHaveBeenLastCalledWith({
				q: "pdf",
				project: "p-invoice",
			}),
		);
		await user.click(await button("Clear filters"));
		expect(await button("All projects")).toBeDefined();
	});

	test("nothing found, with the words as they were typed", async () => {
		api.memory.search.mutate.mockResolvedValue(page([]));
		setSearch({ q: "kubernetes" });
		renderMemory("/memory");
		expect(await text("Nothing found")).toBeDefined();
		expect(await text("No passage matches “kubernetes”.")).toBeDefined();
		expect(await button("Clear search")).toBeDefined();
	});

	test("pages neod wrote are a group of their own, and lead to their note", async () => {
		api.memory.search.mutate.mockResolvedValue({
			...page([]),
			pages: [
				{
					page: "pg-pump",
					noteId: "n-pump",
					title: "The pump",
					best: { text: "The pump runs at night.", marks: [[4, 8]] },
				},
				{
					page: "pg-two",
					noteId: "n-two",
					title: null,
					best: { text: "A pump of another kind.", marks: [[2, 6]] },
				},
			],
		});
		setSearch({ q: "pump" });
		renderMemory("/memory");
		expect(await text("2 pages")).toBeDefined();
		const first = screen.getByRole("link", { name: /The pump/ });
		expect(first.getAttribute("href")).toBe("/notes/n-pump");
		expect(first.querySelector("mark")?.textContent).toBe("pump");
		const untitled = screen.getByRole("link", { name: /Untitled/ });
		expect(untitled.getAttribute("href")).toBe("/notes/n-two");
		// pages alone are something found
		expect(screen.queryByText("Nothing found")).toBeNull();
		expect(screen.queryByText("Not an exact match")).toBeNull();
	});

	test("a page found by meaning alone stands with the nearest", async () => {
		api.memory.search.mutate.mockResolvedValue({
			...page([]),
			pages: [
				{
					page: "pg-pump",
					noteId: "n-pump",
					title: "Water",
					best: { text: "It runs at night.", marks: [] },
				},
			],
		});
		setSearch({ q: "pump" });
		renderMemory("/memory");
		expect(await text("Not an exact match")).toBeDefined();
		expect(await text("1 page")).toBeDefined();
	});

	test("while the index is rebuilt it says so", async () => {
		api.memory.search.mutate.mockResolvedValue({
			...page([9]),
			rebuilding: true,
		});
		api.memory.storage.get.query.mockResolvedValue(
			storage({ rebuildPercent: 64 }),
		);
		setSearch({ q: "pdf" });
		renderMemory("/memory");
		expect(await text("The search index is being rebuilt")).toBeDefined();
		expect(await text("64%")).toBeDefined();
	});

	test("as long as neod cannot search it says so in one sentence", async () => {
		api.memory.search.mutate.mockRejectedValue(
			trpcError("Search is not ready yet", "UNAVAILABLE"),
		);
		setSearch({ q: "pdf" });
		renderMemory("/memory");
		expect(await text("Search is not ready yet")).toBeDefined();
	});

	test("says that search is not running, and what to look at", async () => {
		api.memory.search.mutate.mockRejectedValue(
			trpcError("Search is not running", "UNAVAILABLE"),
		);
		setSearch({ q: "pdf" });
		renderMemory("/memory");
		expect(await text("Search is not running")).toBeDefined();
		expect(await text(/journalctl -u neo-memory/)).toBeDefined();
	});

	test("says when neod takes nothing from the computers, and the owner confirms", async () => {
		const user = userEvent.setup();
		api.memory.receiving.state.query.mockResolvedValue({
			open: false,
			reason: "list-missing",
		});
		api.memory.receiving.confirm.mutate.mockResolvedValue({
			open: true,
			reason: null,
		});
		renderMemory("/memory");
		expect(
			await text("neod takes nothing from your computers right now"),
		).toBeDefined();
		await user.click(await button("Confirm"));
		await waitFor(() =>
			expect(
				screen.queryByText("neod takes nothing from your computers right now"),
			).toBeNull(),
		);
		expect(confirmed).toHaveBeenCalled();
	});

	for (const [label, putBack] of [
		["Yes, put back", true],
		["No", false],
	] as const)
		test(`asks after a restore whether to put the conversations back: ${label}`, async () => {
			const user = userEvent.setup();
			api.memory.receiving.state.query.mockResolvedValue({
				open: false,
				reason: "put-back",
				askPutBack: true,
			});
			api.memory.receiving.putBack.mutate.mockResolvedValue({
				open: true,
				reason: null,
			});
			renderMemory("/memory");
			expect(
				await text("Put back the conversations from the backup?"),
			).toBeDefined();
			expect(
				await text(/What was deleted after that backup comes back too\./),
			).toBeDefined();
			await user.click(await button(label));
			await waitFor(() =>
				expect(
					screen.queryByText("Put back the conversations from the backup?"),
				).toBeNull(),
			);
			expect(api.memory.receiving.putBack.mutate).toHaveBeenCalledWith({
				putBack,
			});
			expect(confirmed).toHaveBeenCalled();
		});

	test("after a restore the keep time waits to be confirmed, also while neod takes what comes", async () => {
		const user = userEvent.setup();
		api.memory.receiving.state.query.mockResolvedValue({
			open: true,
			reason: null,
			confirmKeep: { keepMonths: 3 },
		});
		api.memory.receiving.confirmKeep.mutate.mockResolvedValue({
			open: true,
			reason: null,
		});
		renderMemory("/memory");
		expect(await text(/conversations are kept for 3 months/)).toBeDefined();
		expect(
			screen.queryByText("neod takes nothing from your computers right now"),
		).toBeNull();
		await user.click(await button("Confirm keep time"));
		await waitFor(() =>
			expect(screen.queryByText(/conversations are kept for/)).toBeNull(),
		);
		expect(api.memory.receiving.confirmKeep.mutate).toHaveBeenCalled();
	});

	test("after a restore it says how many conversations are listed without their content", async () => {
		api.memory.receiving.state.query.mockResolvedValue({
			open: true,
			reason: null,
			confirmKeep: { keepMonths: 3, lost: 2 },
		});
		renderMemory("/memory");
		expect(
			await text(
				/2 conversations are listed without their content: the restored backup did not hold it/,
			),
		).toBeDefined();
	});

	test("says that a restore is still being finished, with nothing to confirm", async () => {
		api.memory.receiving.state.query.mockResolvedValue({
			open: false,
			reason: "restoring",
		});
		renderMemory("/memory");
		expect(await text(/putting your conversations back/)).toBeDefined();
		expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
	});
});

describe("a conversation", () => {
	const rows = [
		row(40, { text: "Why is the <img src=x> line missing?" }),
		row(41, { kind: "read", text: "", file: "src/pdf.ts" }),
		row(42, { kind: "read", text: "", file: "src/page.ts" }),
		row(43, {
			kind: "command",
			text: "pnpm test pdf",
			output: "1 failed\nTOKEN=[secret removed: token]",
		}),
		row(44, {
			kind: "change",
			text: "--- before\na\nb\n+++ after\nc",
			file: "src/pdf.ts",
		}),
		row(45, { kind: "answer", text: "Fixed the margin." }),
	];
	beforeEach(() => {
		api.memory.conversations.get.query.mockResolvedValue(
			conversation(rows, { next: 46 }),
		);
	});
	test("shows a paste as text, without the marks around it", async () => {
		api.memory.conversations.get.query.mockResolvedValue(
			conversation(
				[
					row(1, {
						text: '<pasted_content id="a1">\nTypeError: x\n</pasted_content id="a1">\nWhy does it fail?',
					}),
				],
				{ next: 2 },
			),
		);
		renderMemory("/memory/c/s-pdf");
		const shown = await text(/Why does it fail/);
		expect(shown.textContent).toBe("TypeError: x\nWhy does it fail?");
	});

	test("a command whose output was left out says so, another one says it had none", async () => {
		api.memory.conversations.get.query.mockResolvedValue(
			conversation([
				row(1, { kind: "command", text: "cat .env", outputLeftOut: true }),
				row(2, { kind: "command", text: "mkdir dist" }),
			]),
		);
		const user = userEvent.setup();
		const { container } = renderMemory("/memory/c/s-pdf");
		await user.click(await screen.findByText("cat .env"));
		await user.click(screen.getByText("mkdir dist"));
		const [left, none] = container.querySelectorAll("details");
		expect(left?.textContent).toContain(
			"Output left out: the command may reach a secret file or a place outside the project, or neod cannot follow it",
		);
		expect(left?.textContent).not.toContain("No output");
		expect(none?.textContent).toContain("No output");
		expect(none?.textContent).not.toContain("left out");
	});

	test("opens at the found place and shows each kind", async () => {
		const user = userEvent.setup();
		const { container } = renderMemory("/memory/c/s-pdf/43");
		expect(await text("pnpm test pdf")).toBeDefined();
		expect(api.memory.conversations.get.query).toHaveBeenCalledWith({
			session: "s-pdf",
			from: 13,
		});
		expect(container.querySelector("img")).toBeNull();
		expect(screen.getByText(/<img src=x>/)).toBeDefined();
		// the found command is open
		const found = container.querySelector(".is-found");
		expect(found?.textContent).toContain("$ pnpm test pdf");
		expect(found?.querySelector(".mm-secret")?.textContent).toBe(
			"secret removed: token",
		);
		const read = container.querySelectorAll(".mm-read");
		expect(read).toHaveLength(1);
		expect(read[0]?.textContent).toBe("Read src/pdf.tssrc/page.tsnames only");
		const change = screen.getByText(/^Changed/).closest("summary");
		expect(change?.textContent).toContain("+1 −2");
		expect(container.querySelector(".mm-diff")).toBeNull();
		await user.click(change as HTMLElement);
		expect(container.querySelectorAll(".mm-diff .is-del")).toHaveLength(2);
		// more follows, so this is not the end yet
		expect(await button("Show later messages")).toBeDefined();
		expect(screen.queryByText("End of the conversation")).toBeNull();
	});

	test("loads earlier and later rows", async () => {
		const user = userEvent.setup();
		api.memory.conversations.get.query.mockImplementation(
			async ({ from }: { from: number }) => {
				const numbers = Array.from({ length: 10 }, (_, i) => from + i).filter(
					(n) => n <= 90,
				);
				const next = from + numbers.length;
				return conversation(
					numbers.map((n) => row(n)),
					{ next: next <= 90 ? next : null },
				);
			},
		);
		renderMemory("/memory/c/s-pdf/60");
		expect(await text("row 60")).toBeDefined();
		await user.click(await button("Show later messages"));
		expect(await text("row 70")).toBeDefined();
		await user.click(await button("Show earlier messages"));
		expect(await text("row 1")).toBeDefined();
		// nothing is missing and nothing is there twice
		const shown = [...document.querySelectorAll("[data-row]")].map((e) =>
			Number(e.getAttribute("data-row")),
		);
		expect(shown).toEqual(Array.from({ length: 79 }, (_, i) => i + 1));
		expect(
			screen.queryByRole("button", { name: "Show earlier messages" }),
		).toBe(null);
	});

	test("walks the matches of the search", async () => {
		setSearch({ q: "pdf" });
		api.memory.search.mutate.mockResolvedValue(page([43, 40, 45]));
		renderMemory("/memory/c/s-pdf/43");
		expect(await text("2 of 3")).toBeDefined();
		expect(
			screen.getByRole("link", { name: "Previous match" }).getAttribute("href"),
		).toBe("/memory/c/s-pdf/40");
		expect(
			screen.getByRole("link", { name: "Next match" }).getAttribute("href"),
		).toBe("/memory/c/s-pdf/45");
	});

	test("a deleted conversation says so", async () => {
		api.memory.conversations.get.query.mockRejectedValue(
			trpcError("No such conversation", "NOT_FOUND"),
		);
		renderMemory("/memory/c/s-gone/3");
		expect(await text("This conversation was deleted")).toBeDefined();
		expect(await text("It is no longer in neod.")).toBeDefined();
	});
});

describe("projects", () => {
	test("what waits comes with a way to answer it", async () => {
		renderMemory("/memory/projects");
		expect(await text("1 project is waiting for your answer")).toBeDefined();
		expect(
			(
				await screen.findByRole("link", { name: "Answer for garden-planner" })
			).getAttribute("href"),
		).toBe("/memory/projects/p-garden");
		expect(await text("Only the name is known")).toBeDefined();
		expect(screen.getByText("~/code/invoice-tool")).toBeDefined();
		expect(screen.getByText("Waiting for your answer")).toBeDefined();
	});

	test("a waiting folder is answered for the computer that asked", async () => {
		const user = userEvent.setup();
		api.memory.projects.get.query.mockResolvedValue(garden);
		api.memory.projects.setAnswer.mutate.mockResolvedValue({
			project: "p-garden",
		});
		const { container } = renderMemory("/memory/projects/p-garden");
		await user.click(await button("Only facts"));
		expect(api.memory.projects.setAnswer.mutate).toHaveBeenCalledWith({
			project: "p-garden",
			device: "d-laptop",
			answer: "facts",
		});
		expect(await text("Saved: only facts")).toBeDefined();
		// nothing is stored, so there is nothing to list or delete
		expect(container.textContent).not.toContain("Delete project data");
	});

	test("Yes to No asks whether to keep what is stored, and Delete takes that computer's part", async () => {
		const user = userEvent.setup();
		const after = project({
			computers: [part({ answer: "no", keepPending: true })],
		});
		api.memory.projects.get.query
			.mockResolvedValueOnce(invoice)
			.mockResolvedValue(after);
		api.memory.projects.setAnswer.mutate.mockResolvedValue({
			project: "p-invoice",
		});
		api.memory.storage.delete.mutate.mockResolvedValue({
			sessions: 2,
			bytes: 3_000_000,
		});
		renderMemory("/memory/projects/p-invoice");
		await user.selectOptions(
			await screen.findByRole("combobox", { name: "Answer for laptop" }),
			"no",
		);
		const keep = await dialog();
		expect(keep.textContent).toContain("Keep or delete what is stored?");
		expect(keep.textContent).toContain(
			"laptop has stopped sending invoice-tool.",
		);
		expect(keep.textContent).toContain(
			"neod holds 2 sessions (3.0 MB) from laptop.",
		);
		expect(await text("Sending stopped on laptop")).toBeDefined();
		await user.click(within(keep).getByRole("button", { name: "Delete…" }));
		const sure = await dialog();
		expect(sure.textContent).toContain("Delete invoice-tool data from laptop?");
		expect(sure.textContent).toContain(
			"They are gone from the search at once.",
		);
		expect(sure.textContent).toContain("until those backups expire");
		await user.click(
			within(sure).getByRole("button", { name: "Delete 2 sessions" }),
		);
		await waitFor(() =>
			expect(api.memory.storage.delete.mutate).toHaveBeenCalledWith({
				by: "project",
				project: "p-invoice",
				devices: ["d-laptop"],
			}),
		);
		expect(confirmed).toHaveBeenCalled();
	});

	test("closing the question keeps everything, and it stays on the page", async () => {
		const user = userEvent.setup();
		api.memory.projects.get.query.mockResolvedValue(
			project({ computers: [part({ answer: "no", keepPending: true })] }),
		);
		renderMemory("/memory/projects/p-invoice");
		expect(
			await text(/laptop has stopped sending. neod still holds 3.0 MB/),
		).toBeDefined();
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(await button("Keep"));
		expect(api.memory.projects.keep.mutate).toHaveBeenCalledWith({
			project: "p-invoice",
			devices: ["d-laptop"],
		});
	});

	const filesOfTheProject = () =>
		agentFolder({
			files: [
				agentFile({ name: "plan.md" }),
				agentFile({ name: "notes.md" }),
				agentFile({ name: "other.md", projectId: "p-garden" }),
			],
		});

	test("a No says how many Agent files came from the project, that they stay, and where they are", async () => {
		const user = userEvent.setup();
		api.memory.agentFiles.list.query.mockResolvedValue(filesOfTheProject());
		api.memory.projects.get.query
			.mockResolvedValueOnce(invoice)
			.mockResolvedValue(
				project({ computers: [part({ answer: "no", keepPending: true })] }),
			);
		api.memory.projects.setAnswer.mutate.mockResolvedValue({
			project: "p-invoice",
		});
		renderMemory("/memory/projects/p-invoice");
		await user.selectOptions(
			await screen.findByRole("combobox", { name: "Answer for laptop" }),
			"no",
		);
		const keep = await dialog();
		await waitFor(() =>
			expect(keep.textContent).toContain(
				"2 Agent files came from this project. They stay",
			),
		);
		expect(
			within(keep)
				.getByRole("link", { name: "Show Agent files" })
				.getAttribute("href"),
		).toBe("/memory/files");
	});

	test.each(["no", "facts"] as const)(
		"the project's page says it too where no window asks: %s",
		async (answer) => {
			api.memory.agentFiles.list.query.mockResolvedValue(filesOfTheProject());
			api.memory.projects.get.query.mockResolvedValue(
				project({ computers: [part({ answer })] }),
			);
			renderMemory("/memory/projects/p-invoice");
			expect(await text(/2 Agent files came from this project/)).toBeDefined();
		},
	);

	test("and not while every computer says Yes", async () => {
		api.memory.agentFiles.list.query.mockResolvedValue(filesOfTheProject());
		api.memory.projects.get.query.mockResolvedValue(invoice);
		const { container } = renderMemory("/memory/projects/p-invoice");
		await screen.findByRole("combobox", { name: "Answer for laptop" });
		expect(container.textContent).not.toContain("Agent files came from");
	});

	test("No on all computers, and it says so once it is so", async () => {
		const user = userEvent.setup();
		api.memory.projects.get.query
			.mockResolvedValueOnce(invoice)
			.mockResolvedValue(
				project({ blocked: true, computers: [part({ answer: "no" })] }),
			);
		renderMemory("/memory/projects/p-invoice");
		await user.click(await button("No on all computers"));
		expect(api.memory.projects.block.mutate).toHaveBeenCalledWith({
			project: "p-invoice",
			blocked: true,
		});
		const done = await button("Every computer says No");
		expect((done as HTMLButtonElement).disabled).toBe(true);
	});

	test("only facts and a second project of the same repository are said", async () => {
		api.memory.projects.get.query.mockResolvedValue(
			project({
				computers: [part({ answer: "facts" })],
				sameRepositoryAs: "p-other",
			}),
		);
		api.memory.draw.status.query.mockResolvedValue(
			drawStatus({ state: "off" }),
		);
		renderMemory("/memory/projects/p-invoice");
		expect(
			await text("Nothing is taken from this project right now"),
		).toBeDefined();
		expect(await text("Another project has the same repository")).toBeDefined();
		expect(
			screen.getByRole("link", { name: "Open it" }).getAttribute("href"),
		).toBe("/memory/projects/p-other");
		// the computer that never asked has no answer to change
		expect(
			screen.getByText(
				"Not asked yet. It asks when you first open the project there.",
			),
		).toBeDefined();
		expect(
			screen.queryByRole("combobox", { name: "Answer for work-laptop" }),
		).toBeNull();
	});

	test("forgetting says what goes, asks for the password and leaves the page", async () => {
		const user = userEvent.setup();
		const { router } = renderMemory("/memory/projects/p-invoice");
		await user.click(await button("Forget project…"));
		const sure = await dialog();
		for (const said of [
			"Everything about this project goes: its conversations, its name, its folder and every answer.",
			"The computers ask again the next time it is opened.",
			"A “No on all computers” is gone too.",
			"Older encrypted backups still contain it until those backups expire.",
		])
			expect(sure.textContent).toContain(said);
		await user.click(
			within(sure).getByRole("button", { name: "Forget project" }),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/memory/projects"),
		);
		expect(api.memory.projects.forget.mutate).toHaveBeenCalledWith({
			project: "p-invoice",
		});
		expect(confirmed).toHaveBeenCalled();
	});
});

describe("computers", () => {
	test("state, what waits, what it may see and who is gone", async () => {
		api.memory.computers.list.query.mockResolvedValue([
			computer({ granted: ["p-garden"] }),
			work,
			computer({ id: "d-old", name: "old-laptop", removedAt: NOW }),
		]);
		renderMemory("/memory/computers");
		const card = await screen.findByRole("region", { name: "work-laptop" });
		expect(card.textContent).toContain("Not seen for");
		expect(card.textContent).toContain("12 messages, as of");
		expect(card.textContent).toContain(
			"Only what it sends, and it sends nothing yet",
		);
		const own = screen.getByRole("region", { name: "laptop" });
		expect(own.textContent).toContain("added by you");
		expect(screen.queryByRole("region", { name: "old-laptop" })).toBeNull();
		await userEvent.click(await button("Stop laptop seeing garden-planner"));
		expect(api.memory.computers.setGrants.mutate).toHaveBeenCalledWith({
			device: "d-laptop",
			projects: [],
		});
	});

	test("allowing more asks for the password", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/computers");
		const card = await screen.findByRole("region", { name: "work-laptop" });
		await user.click(
			within(card).getByRole("button", { name: "Allow more projects…" }),
		);
		const box = await dialog();
		expect(box.textContent).toContain("What may work-laptop see?");
		expect(box.textContent).toContain("Sent by laptop");
		await user.click(within(box).getByRole("checkbox", { name: /invoice/ }));
		await user.click(within(box).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.memory.computers.setGrants.mutate).toHaveBeenCalledWith({
				device: "d-work",
				projects: ["p-invoice"],
			}),
		);
		expect(confirmed).toHaveBeenCalled();
	});

	const shared = project({
		computers: [part(), part({ device: "d-work", answer: "facts" })],
	});

	test("a shared project shows what the computer may read of it, and offers the rest", async () => {
		const user = userEvent.setup();
		api.memory.projects.list.query.mockResolvedValue([shared]);
		renderMemory("/memory/computers");
		const card = await screen.findByRole("region", { name: "work-laptop" });
		expect(
			await within(card).findByText("invoice-tool, only what it sent"),
		).toBeDefined();
		expect(screen.getByText(/sees only what it sent itself/)).toBeDefined();
		await user.click(
			within(card).getByRole("button", { name: "Allow more projects…" }),
		);
		const box = await dialog();
		expect(box.textContent).toContain("It always sees what it sent itself.");
		expect(box.textContent).toContain(
			"Also what laptop sent. Its sessions are told of it at their start.",
		);
		await user.click(within(box).getByRole("checkbox", { name: /invoice/ }));
		await user.click(within(box).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.memory.computers.setGrants.mutate).toHaveBeenCalledWith({
				device: "d-work",
				projects: ["p-invoice"],
			}),
		);
		expect(confirmed).toHaveBeenCalled();
	});

	test("the OK for a shared project is taken away again", async () => {
		api.memory.projects.list.query.mockResolvedValue([shared]);
		api.memory.computers.list.query.mockResolvedValue([
			computer({ granted: ["p-invoice"] }),
			work,
		]);
		renderMemory("/memory/computers");
		const card = await screen.findByRole("region", { name: "laptop" });
		expect(
			await within(card).findByText("invoice-tool, also from other computers"),
		).toBeDefined();
		await userEvent.click(
			await button(
				"Stop laptop seeing what other computers sent to invoice-tool",
			),
		);
		expect(api.memory.computers.setGrants.mutate).toHaveBeenCalledWith({
			device: "d-laptop",
			projects: [],
		});
	});

	test("removing access says what will not arrive", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/computers");
		const card = await screen.findByRole("region", { name: "work-laptop" });
		await user.click(
			within(card).getByRole("button", { name: "Remove access…" }),
		);
		const box = await dialog();
		expect(box.textContent).toContain(
			"The 12 messages still waiting on it will not arrive.",
		);
		await user.click(
			within(box).getByRole("button", { name: "Remove access" }),
		);
		expect(api.memory.computers.remove.mutate).toHaveBeenCalledWith({
			device: "d-work",
		});
	});

	const command =
		"curl -fsS https://neo.lab.example.com/memory/connect/ABCDEFGHJKMNPQRSTUVWXYZ234 | sh";

	test("adding a computer: the command, waiting, and the new one", async () => {
		const user = userEvent.setup();
		api.memory.invite.mutate.mockResolvedValue({
			command,
			expiresAt: Date.now() + 600_000,
		});
		renderMemory("/memory/computers");
		await user.click(await button("Add a computer"));
		const box = await dialog();
		expect(await within(box).findByText(command)).toBeDefined();
		expect(box.textContent).toContain("Works once, for");
		expect(box.textContent).not.toContain("Waiting for the computer…");
		await user.click(within(box).getByRole("button", { name: "Copy command" }));
		expect(await text("Waiting for the computer…")).toBeDefined();
		api.memory.computers.list.query.mockResolvedValue([
			laptop,
			work,
			computer({ id: "d-mini", name: "mini-pc" }),
		]);
		expect(
			await screen.findByText("mini-pc is connected", undefined, {
				timeout: 5000,
			}),
		).toBeDefined();
		expect(api.memory.invite.mutate).toHaveBeenCalledTimes(1);
	}, 10_000);

	test("a command that was not used in time", async () => {
		const user = userEvent.setup();
		api.memory.invite.mutate.mockResolvedValue({
			command,
			expiresAt: Date.now() + 1_100,
		});
		renderMemory("/memory/computers");
		await user.click(await button("Add a computer"));
		expect(
			await screen.findByText("The command has expired", undefined, {
				timeout: 4000,
			}),
		).toBeDefined();
		expect(await button("Make a new command")).toBeDefined();
	}, 10_000);

	test("without private names it says what is missing", async () => {
		const user = userEvent.setup();
		api.memory.invite.mutate.mockRejectedValue(
			trpcError(
				"Computers reach neod by its private names. Set up private names first.",
				"INVALID",
			),
		);
		renderMemory("/memory/computers");
		await user.click(await button("Add a computer"));
		expect(await text(/Set up private names first/)).toBeDefined();
	});
});

describe("storage and settings", () => {
	test("says which projects are too large to be looked through", async () => {
		api.memory.storage.get.query.mockResolvedValue(
			storage({ tooLarge: [{ project: "photos", computer: "laptop" }] }),
		);
		renderMemory("/memory/storage");
		expect((await text(/photos on laptop/)).textContent).toContain(
			"of commands only the program’s name is sent",
		);
	});

	test("says of which projects something waits on the computer", async () => {
		api.memory.storage.get.query.mockResolvedValue(
			storage({ waits: [{ project: "photos", computer: "laptop" }] }),
		);
		renderMemory("/memory/storage");
		expect((await text(/photos on laptop/)).textContent).toContain(
			"gone, empty or replaced",
		);
	});

	for (const [files, sentence] of [
		[
			3,
			"3 files (12 kB) on the old place are unknown to neod and were left there.",
		],
		[
			1,
			"1 file (12 kB) on the old place is unknown to neod and was left there.",
		],
	] as const)
		test(`says what a move left on the old place: ${files}`, async () => {
			api.memory.storage.get.query.mockResolvedValue(
				storage({ left: { files, bytes: 12 * 1024 } }),
			);
			renderMemory("/memory/storage");
			expect(await text(sentence)).toBeDefined();
		});

	test("sizes, the disk, and what is said about secrets", async () => {
		renderMemory("/memory/storage");
		expect(await text("240 MB")).toBeDefined();
		expect(screen.getByText("3 sessions, compressed")).toBeDefined();
		expect(screen.getByText("212 GB free")).toBeDefined();
		expect(screen.getByText(/This finds much, not everything:/)).toBeDefined();
		expect(screen.getByText("Nothing chosen")).toBeDefined();
		expect(
			(
				screen.getByRole("button", {
					name: "Rebuild index",
				}) as HTMLButtonElement
			).disabled,
		).toBe(false);
	});

	test("moving to the NAS is asked first", async () => {
		const user = userEvent.setup();
		api.memory.storage.move.mutate.mockResolvedValue({ job: "j1" });
		api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
		renderMemory("/memory/storage");
		await user.click(await button("Move to the NAS…"));
		const box = await dialog();
		expect(box.textContent).toContain("Move conversations to the NAS?");
		expect(box.textContent).toContain(
			"240 MB, share neod, folder neo-host/memory",
		);
		expect(box.textContent).toContain("Encrypted on the NAS");
		await user.click(
			within(box).getByRole("button", { name: "Move to the NAS" }),
		);
		expect(api.memory.storage.move.mutate).toHaveBeenCalledWith({ to: "nas" });
	});

	test("a running move shows how far it is; a stopped one can go on", async () => {
		api.memory.storage.get.query.mockResolvedValue(
			storage({
				move: {
					to: "nas",
					doneBytes: 120_000_000,
					totalBytes: 240_000_000,
					running: false,
				},
			}),
		);
		renderMemory("/memory/storage");
		expect(await text("120 MB of 240 MB")).toBeDefined();
		expect(await button("Try again")).toBeDefined();
		await userEvent.click(await button("Stop"));
		expect(api.memory.storage.stopMove.mutate).toHaveBeenCalled();
		expect(await text("Move stopped")).toBeDefined();
	});

	test("on the NAS, and without one", async () => {
		api.memory.storage.get.query.mockResolvedValue(
			storage({ settings: { keepMonths: null, location: "nas" } }),
		);
		const first = renderMemory("/memory/storage");
		expect(await button("Move back to neod’s disk…")).toBeDefined();
		expect(
			screen.getByText(/The files can’t be opened directly/),
		).toBeDefined();
		first.unmount();
		api.memory.storage.get.query.mockResolvedValue(
			storage({ nasFolder: null }),
		);
		renderMemory("/memory/storage");
		expect(await text(/No NAS is set up/)).toBeDefined();
		expect(screen.queryByRole("button", { name: "Move to the NAS…" })).toBe(
			null,
		);
	});

	test("a shorter keep time asks before anything is deleted", async () => {
		const user = userEvent.setup();
		api.memory.storage.keepSize.query.mockResolvedValue({
			sessions: 2,
			bytes: 1_000_000,
			facts: 0,
		});
		api.memory.storage.setKeep.mutate.mockResolvedValue(
			storage({ settings: { keepMonths: 3, location: "disk" } }),
		);
		renderMemory("/memory/storage");
		await user.selectOptions(
			await screen.findByRole("combobox", { name: "Keep conversations for" }),
			"3",
		);
		const box = await dialog();
		expect(box.textContent).toContain("Keep conversations for 3 months?");
		expect(box.textContent).toContain(
			"They are older than that and are deleted now.",
		);
		expect(api.memory.storage.setKeep.mutate).not.toHaveBeenCalled();
		await user.click(
			within(box).getByRole("button", { name: "Delete 2 sessions" }),
		);
		expect(api.memory.storage.setKeep.mutate).toHaveBeenCalledWith({
			keepMonths: 3,
		});
		expect(confirmed).toHaveBeenCalled();
	});

	test("deleting everything needs the word", async () => {
		const user = userEvent.setup();
		api.memory.storage.deleteSize.query.mockResolvedValue({
			sessions: 3,
			bytes: 240_000_000,
			facts: 0,
		});
		renderMemory("/memory/storage");
		await user.click(await button("By age"));
		await user.selectOptions(
			screen.getByRole("combobox", { name: "What to delete" }),
			"all",
		);
		expect(await text("3 sessions, 240 MB")).toBeDefined();
		await user.click(await button("Delete…"));
		const box = await dialog();
		expect(box.textContent).toContain("Delete all conversations?");
		expect(box.textContent).toContain(
			"The timeline and usage numbers computers reported go too, and the files they wrote into Agent files. A file you changed or replaced since stays.",
		);
		const go = within(box).getByRole("button", { name: "Delete 3 sessions" });
		expect((go as HTMLButtonElement).disabled).toBe(true);
		await user.type(within(box).getByRole("textbox"), "delete");
		await user.click(go);
		expect(api.memory.storage.delete.mutate).toHaveBeenCalledWith({
			by: "everything",
		});
	});

	test("deleting by computer", async () => {
		const user = userEvent.setup();
		api.memory.storage.deleteSize.query.mockResolvedValue({
			sessions: 1,
			bytes: 2_000_000,
			facts: 0,
		});
		renderMemory("/memory/storage");
		await user.click(await button("By computer"));
		await screen.findByRole("option", { name: "laptop" });
		await user.selectOptions(
			screen.getByRole("combobox", { name: "What to delete" }),
			"d-laptop",
		);
		await text("1 session, 2.0 MB");
		await user.click(await button("Delete…"));
		const box = await dialog();
		expect(box.textContent).toContain("Delete conversations from laptop?");
		expect(box.textContent).toContain(
			"Computers that say Yes keep sending new conversations.",
		);
		// more than conversations goes, and the dialog says so
		expect(box.textContent).toContain(
			"The timeline and usage numbers this computer reported go too, and the files it wrote into Agent files. A file you changed or replaced since stays.",
		);
	});

	test("the export asks for the password, then the download starts", async () => {
		const clicked = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});
		api.memory.storage.export.mutate.mockResolvedValue({
			url: "/api/memory/export/ticket",
		});
		renderMemory("/memory/storage");
		await userEvent.click(await button("Export everything"));
		await waitFor(() => expect(clicked).toHaveBeenCalled());
		expect(confirmed).toHaveBeenCalled();
		clicked.mockRestore();
	});
});

describe("the search index", () => {
	const status = (more: Record<string, unknown> = {}) => ({
		...storage().index,
		...more,
	});
	const open = async (index: Record<string, unknown>) => {
		api.memory.storage.get.query.mockResolvedValue(
			storage({ index: status(index), indexBytes: 5_000_000 }),
		);
		renderMemory("/memory/storage");
		await button("Rebuild index");
	};

	test("says what is left by words, with no time while that is not known", async () => {
		await open({ rowsLeft: 1200, meaningLeft: 90, meaningTotal: 100 });
		expect(await text("Indexing: 1,200 messages left.")).toBeDefined();
		expect(screen.queryByText(/left\)|about .* left|estimating/)).toBeNull();
	});

	test("says that words are ready while meaning still comes, with a time only when there is one", async () => {
		await open({ meaningLeft: 4000, meaningTotal: 9000 });
		expect(
			await text(
				"Everything can be found by words. Search by meaning: 4,000 pieces left, estimating the time left.",
			),
		).toBeDefined();
	});

	test("says how long it takes once there is a rate", async () => {
		await open({
			meaningLeft: 4000,
			meaningTotal: 9000,
			secondsLeft: 3 * 3600,
		});
		expect(await text(/about 3 hours left/)).toBeDefined();
	});

	for (const [index, say] of [
		[
			{ paused: "disk-full" },
			"Paused: neod’s disk is almost full. It goes on by itself.",
		],
		[
			{ paused: "hardware-check" },
			"Paused while the hardware check runs. It goes on by itself.",
		],
		[
			{ paused: "unavailable" },
			"Search is not running, neither by words nor by meaning. neod goes on trying. On the server, systemctl status neo-memory.socket and journalctl -u neo-memory say why.",
		],
		[
			{ model: { state: "downloading", doneBytes: 1e8, totalBytes: 437e6 } },
			"Downloading the search model, 100 of 437 MB.",
		],
		[
			{ model: { state: "missing", doneBytes: 0, totalBytes: 437e6 } },
			"The search model is not on neod yet. It is downloaded once the search index runs.",
		],
		[
			{
				model: {
					state: "failed",
					reason: "network",
					doneBytes: 0,
					totalBytes: 437e6,
				},
			},
			"The search model could not be downloaded: huggingface.co cannot be reached. neod tries again.",
		],
		[
			{
				model: {
					state: "failed",
					reason: "checksum",
					doneBytes: 0,
					totalBytes: 437e6,
				},
			},
			"The search model could not be downloaded: what arrived is not the expected file.",
		],
		[
			{ setAside: 2 },
			"2 conversations could not be indexed. neod tries them again when it restarts.",
		],
	] as const)
		test(`says: ${say}`, async () => {
			await open(index);
			expect(await text(say)).toBeDefined();
		});

	test("rebuild is disabled without the model, and asks neod with it", async () => {
		const user = userEvent.setup();
		await open({
			model: { state: "missing", doneBytes: 0, totalBytes: 437e6 },
		});
		expect((await button("Rebuild index")).hasAttribute("disabled")).toBe(true);
		cleanup();
		api.memory.storage.rebuild.mutate.mockResolvedValue(undefined);
		await open({});
		await user.click(await button("Rebuild index"));
		expect(api.memory.storage.rebuild.mutate).toHaveBeenCalled();
	});

	test("results while the model loads say so and are asked again", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		api.memory.search.mutate.mockResolvedValue({
			...page([9]),
			meaning: "loading",
		});
		setSearch({ q: "pdf" });
		renderMemory("/memory");
		expect(
			await text(
				"Searching by words for now. Search by meaning is getting ready.",
			),
		).toBeDefined();
		const asked = api.memory.search.mutate.mock.calls.length;
		api.memory.search.mutate.mockResolvedValue(page([9]));
		await vi.advanceTimersByTimeAsync(3_100);
		expect(api.memory.search.mutate.mock.calls.length).toBeGreaterThan(asked);
		vi.useRealTimers();
	});

	test("says when only words are searched", async () => {
		api.memory.search.mutate.mockResolvedValue({
			...page([9]),
			meaning: "off",
		});
		setSearch({ q: "pdf" });
		renderMemory("/memory");
		expect(
			await text(
				"Searching by words only: the search model is not on neod yet.",
			),
		).toBeDefined();
	});

	test("the search field wakes the index, and the question is never in the address", async () => {
		const user = userEvent.setup();
		api.memory.warm.mutate.mockResolvedValue(undefined);
		renderMemory("/memory");
		await user.type(
			await screen.findByLabelText("Search everything"),
			"Zebrakennwort",
		);
		expect(api.memory.warm.mutate).toHaveBeenCalled();
		expect(window.location.href).not.toContain("Zebrakennwort");
	});
});
