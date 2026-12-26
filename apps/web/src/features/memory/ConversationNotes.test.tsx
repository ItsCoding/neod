import type { MemoryNote, MemoryRunningSummary } from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { passesAxe } from "./axe-check";
import { computer, conversation, DAY, NOW, project, row } from "./fixtures";
import { resetSearch, setSearch } from "./search-store";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

const from = {
	project: "p-invoice",
	session: "s-1",
	device: "d-laptop",
	by: "computer" as const,
};
const note = (over: Partial<MemoryNote> = {}): MemoryNote => ({
	...from,
	id: "n-1",
	kind: "problem",
	title: "The sum was rounded <b>twice</b>",
	text: "![x](https://example.com/track.png) [open](https://example.com)",
	files: ["src/total.ts"],
	first: 2,
	last: 3,
	at: NOW - DAY,
	...over,
});
const summary = (): MemoryRunningSummary => ({
	...from,
	id: "r-1",
	asked: "Why the total is wrong",
	done: "Round the sum",
	learned: "",
	next: "Add a test",
	at: NOW - DAY,
});

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.conversations.get.query.mockResolvedValue(
		conversation([row(1), row(2), row(3)], { session: "s-1" }),
	);
	api.memory.runningNotes.get.query.mockResolvedValue({
		who: "computer",
		except: [],
		draws: true,
		paused: [],
	});
	api.memory.runningNotes.conversation.query.mockResolvedValue({
		summary: summary(),
		notes: [
			note(),
			note({
				id: "n-2",
				kind: "decision",
				title: "Round the sum",
				agent: "a-1",
				first: null,
				last: null,
			}),
		],
	});
	api.memory.runningNotes.delete.mutate.mockResolvedValue(undefined);
	api.memory.runningNotes.deleteAll.mutate.mockResolvedValue(undefined);
});

const notes = () => screen.findByRole("region", { name: "Notes" });

describe("a conversation with notes", () => {
	test("says of a note that a newer one took its place", async () => {
		api.memory.runningNotes.conversation.query.mockResolvedValue({
			summary: null,
			notes: [
				note({ title: "Port 3000", replacedBy: "n-2" }),
				note({ id: "n-2", title: "Port 4100" }),
			],
		});
		renderMemory("/memory/c/s-1");
		const items = within(await notes()).getAllByRole("listitem");
		expect(items[0]?.textContent).toContain("Replaced");
		expect(items[1]?.textContent).not.toContain("Replaced");
	});

	test("shows the developer's own words on a decision, as text", async () => {
		api.memory.runningNotes.conversation.query.mockResolvedValue({
			summary: null,
			notes: [
				note({ kind: "decision", quote: "Beds in <b>beds.json</b>, always." }),
				note({ id: "n-2" }),
			],
		});
		renderMemory("/memory/c/s-1");
		const items = within(await notes()).getAllByRole("listitem");
		expect(items[0]?.textContent).toContain(
			"Your words: “Beds in <b>beds.json</b>, always.”",
		);
		expect(items[1]?.textContent).not.toContain("Your words");
	});

	test("the summary on top, the notes as text, a jump where the place is known", async () => {
		renderMemory("/memory/c/s-1");
		const card = await notes();
		const top = screen.getByRole("region", { name: "Summary" });
		expect(top.textContent).toContain("Asked for");
		expect(top.textContent).toContain("Add a test");
		expect(top.textContent).not.toContain("Learned");
		expect(card.textContent).toContain("The sum was rounded <b>twice</b>");
		expect(card.textContent).toContain("![x](https://example.com/track.png)");
		expect(card.querySelector("img, b b")).toBeNull();
		expect(card.textContent).toContain("From a helper agent");
		const jumps = within(card).getAllByRole("link", {
			name: "Show in the conversation",
		});
		expect(jumps.map((a) => a.getAttribute("href"))).toEqual([
			"/memory/c/s-1/2",
		]);
	});

	test("says which lines Claude Code is not told, and why", async () => {
		api.memory.runningNotes.conversation.query.mockResolvedValue({
			summary: { ...summary(), notTold: ["done", "next"] },
			notes: [
				note({ id: "n-1" }),
				{ ...note({ id: "n-2", title: "Run the sum" }), notTold: ["title"] },
				{ ...note({ id: "n-3", title: "Both" }), notTold: ["title", "text"] },
			],
		});
		renderMemory("/memory/c/s-1");
		const list = within(await notes());
		const [first, second, third] = list.getAllByRole("listitem");
		expect(first?.textContent).not.toContain("is not told");
		expect(second?.textContent).toContain(
			"Run the sumClaude Code is not told this line: it reads like an order or a permission.",
		);
		expect(third?.textContent).toContain(
			"Claude Code is not told this note: it reads like an order or a permission.",
		);
		const top = screen.getByRole("region", { name: "Summary" }).textContent;
		expect(top).toContain(
			"Round the sumClaude Code is not told this line: it reads like",
		);
		expect(top).toContain(
			"Add a testClaude Code is not told this line, only that an open point is left out:",
		);
		expect(top).not.toContain("Why the total is wrongClaude Code");
	});

	test("passes axe: the page with its notes, a line not told, and the question before deleting", async () => {
		api.memory.runningNotes.conversation.query.mockResolvedValue({
			summary: { ...summary(), notTold: ["done"] },
			notes: [{ ...note(), notTold: ["text"] }],
		});
		renderMemory("/memory/c/s-1");
		const list = await notes();
		await passesAxe();
		await userEvent.click(
			within(list).getByRole("button", { name: /^Delete the note/ }),
		);
		await screen.findByRole("dialog");
		await passesAxe();
	});

	test("deletes one note after asking", async () => {
		renderMemory("/memory/c/s-1");
		await notes();
		await userEvent.click(
			screen.getByRole("button", { name: "Delete the note “Round the sum”" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Delete this note?",
		});
		expect(dialog.textContent).toContain("The conversation stays.");
		expect(api.memory.runningNotes.delete.mutate).not.toHaveBeenCalled();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete note" }),
		);
		await waitFor(() =>
			expect(api.memory.runningNotes.delete.mutate).toHaveBeenCalledWith({
				ids: ["n-2"],
			}),
		);
	});

	test("deletes all, saying how many", async () => {
		renderMemory("/memory/c/s-1");
		await notes();
		await userEvent.click(screen.getByRole("button", { name: "Delete all…" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Delete all 2 notes and the summary?",
		});
		expect(dialog.textContent).toContain("until those backups expire");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete notes" }),
		);
		await waitFor(() =>
			expect(api.memory.runningNotes.deleteAll.mutate).toHaveBeenCalledWith({
				session: "s-1",
			}),
		);
	});

	test("says when there are none", async () => {
		api.memory.runningNotes.conversation.query.mockResolvedValue({
			summary: null,
			notes: [],
		});
		api.memory.runningNotes.get.query.mockResolvedValue({
			who: "off",
			except: [],
			draws: true,
			paused: [],
		});
		renderMemory("/memory/c/s-1");
		expect(
			await screen.findByText(
				"No notes for this conversation. Running notes are off.",
			),
		).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Notes" })).toBeNull();
	});

	test("the conversation is read when the notes cannot be", async () => {
		api.memory.runningNotes.conversation.query.mockRejectedValue(
			new Error("boom"),
		);
		renderMemory("/memory/c/s-1");
		expect(await screen.findByText("The notes cannot be read")).toBeTruthy();
		expect(screen.getByText("End of the conversation")).toBeTruthy();
	});
});

describe("notes in the search", () => {
	beforeEach(() => {
		resetSearch();
		api.memory.overview.query.mockResolvedValue({
			sessions: 1,
			projects: 1,
			computers: 1,
			bytes: 1,
			oldestAt: null,
			waiting: [],
			keepOrDelete: [],
		});
		api.memory.receiving.state.query.mockResolvedValue({
			open: true,
			reason: null,
		});
		api.memory.search.mutate.mockResolvedValue({
			conversations: [],
			rebuilding: false,
			notes: [
				note(),
				note({
					id: "n-9",
					session: null,
					first: null,
					imported: "claude-mem",
					title: "An imported total",
				}),
			],
			summaries: [summary()],
			notesTotal: 30,
		});
	});

	test("notes and summaries are found, each leading to its place", async () => {
		setSearch({ q: "total" });
		renderMemory("/memory");
		expect(await screen.findByText("3 notes")).toBeTruthy();
		expect(
			screen.getByText("In all: 30 notes. The best are shown."),
		).toBeTruthy();
		expect(screen.queryByText("Nothing found")).toBeNull();
		const hit = screen.getAllByText("Note · Problem")[0]?.closest("a");
		expect(hit?.getAttribute("href")).toBe("/memory/c/s-1/2");
		expect(
			screen.getByText("Note · Summary").closest("a")?.getAttribute("href"),
		).toBe("/memory/c/s-1");
		// an imported one without a conversation here is not a link
		expect(screen.getByText("From claude-mem").closest("a")).toBeNull();
		expect(document.querySelector(".mm-hits img")).toBeNull();
	});
});
