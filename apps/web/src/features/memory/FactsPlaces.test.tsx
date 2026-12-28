import { NEEDS_RETENTION } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { drawStatus, fact, storageInfo } from "./facts-fixtures";
import { resetFactsView } from "./facts-store";
import {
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
const confirmed = vi.hoisted(() => vi.fn());
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => confirmed,
}));

const dialog = () => screen.findByRole("dialog");
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const text = (content: string | RegExp) => screen.findByText(content);

const onlyFacts = project({
	computers: [part({ answer: "facts", sessions: 0, bytes: 0, older: null })],
	sessions: 0,
	bytes: 0,
	latest: [],
});

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	resetSearch();
	resetFactsView();
	localStorage.clear();
	Object.assign(api, makeApi());
	confirmed.mockImplementation((run: () => Promise<unknown>) => run());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.projects.get.query.mockResolvedValue(project());
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.receiving.state.query.mockResolvedValue({
		open: true,
		reason: null,
	});
	api.memory.draw.status.query.mockResolvedValue(drawStatus());
	api.memory.draw.project.query.mockResolvedValue({
		waiting: null,
		lost: null,
		lastAt: NOW - DAY,
	});
	api.memory.facts.list.query.mockResolvedValue({ facts: [fact()], total: 3 });
	api.memory.facts.told.query.mockResolvedValue({
		text: '<neod-memory tag="ab12" projects="p-invoice">\nNotes from neod\'s memory about invoice-tool.\n- 21 Dec: <b>host</b>\n</neod-memory>',
		after: null,
	});
	api.memory.storage.deleteSize.query.mockResolvedValue({
		sessions: 2,
		bytes: 3_000_000,
		facts: 4,
	});
	api.memory.overview.query.mockResolvedValue({
		sessions: 3,
		projects: 1,
		computers: 1,
		bytes: 5_000_000,
		oldestAt: null,
		waiting: [],
		keepOrDelete: [],
	});
});

describe("a project's page", () => {
	test("shows its facts and, as text, what Claude is told", async () => {
		const { container } = renderMemory("/memory/projects/p-invoice");
		expect(
			await screen.findByRole("link", { name: /every host/ }),
		).toBeTruthy();
		expect(await text(/Notes from neod's memory/)).toBeTruthy();
		expect(container.querySelector("pre b")).toBeNull();
		expect(container.querySelector("pre")?.textContent).not.toContain(
			"neod-memory",
		);
		expect(
			screen.getByRole("button", { name: /All 3 facts of this project/ }),
		).toBeTruthy();
		expect(api.memory.facts.list.query).toHaveBeenCalledWith(
			expect.objectContaining({ project: "p-invoice" }),
		);
	});

	test("shows the text after a compaction, or says that no session has notes", async () => {
		renderMemory("/memory/projects/p-invoice");
		await userEvent.click(await button("After a compaction"));
		expect(
			await text(/No session of this project has notes written on a computer/),
		).toBeTruthy();
	});

	test("the newest noted session, as text, with its computer", async () => {
		api.memory.facts.told.query.mockResolvedValue({
			text: "",
			after: {
				device: "d-laptop",
				computer: "laptop",
				text: '<neod-memory tag="ab12" projects="p-invoice">\nThis session, before the conversation was compacted.\n- <img src=x>\n</neod-memory>',
			},
		});
		const { container } = renderMemory("/memory/projects/p-invoice");
		await userEvent.click(await button("After a compaction"));
		expect(await text(/This session, before the conversation/)).toBeTruthy();
		expect(container.querySelector("pre img")).toBeNull();
		expect(container.querySelector("pre")?.textContent).not.toContain(
			"neod-memory",
		);
		expect(await text(/of 8,000 characters/)).toBeTruthy();
	});

	test("names a single fact's history without “All 1”", async () => {
		api.memory.facts.list.query.mockResolvedValue({
			facts: [fact()],
			total: 1,
		});
		renderMemory("/memory/projects/p-invoice");
		expect(await button("1 fact of this project, with history")).toBeTruthy();
	});

	test("an only-facts project says what waits and can throw it away", async () => {
		api.memory.projects.get.query.mockResolvedValue(onlyFacts);
		api.memory.draw.project.query.mockResolvedValue({
			waiting: { sessions: 1, nextAt: NOW, deadline: NOW + DAY },
			lost: null,
			lastAt: null,
		});
		api.memory.draw.dropText.mutate.mockResolvedValue(undefined);
		renderMemory("/memory/projects/p-invoice");
		expect(
			await text("1 session is waiting: it could not be drawn yet"),
		).toBeTruthy();
		await userEvent.click(await button("Delete the text now"));
		await waitFor(() =>
			expect(api.memory.draw.dropText.mutate).toHaveBeenCalledWith({
				project: "p-invoice",
			}),
		);
	});

	test("an only-facts project says when nothing can be taken", async () => {
		api.memory.projects.get.query.mockResolvedValue(onlyFacts);
		api.memory.draw.status.query.mockResolvedValue(
			drawStatus({ state: "no-key", key: false }),
		);
		renderMemory("/memory/projects/p-invoice");
		expect(
			await text("Nothing is taken from this project right now"),
		).toBeTruthy();
		expect(screen.getByText(/no key/)).toBeTruthy();
	});

	test("refused for data retention: what waits says why, offers Sonnet and names the day it goes", async () => {
		api.memory.projects.get.query.mockResolvedValue(onlyFacts);
		api.memory.draw.status.query.mockResolvedValue(
			drawStatus({ state: "retention" }),
		);
		api.memory.draw.project.query.mockResolvedValue({
			waiting: { sessions: 1, nextAt: NOW + DAY, deadline: NOW + DAY },
			lost: null,
			lastAt: null,
		});
		const { container } = renderMemory("/memory/projects/p-invoice");
		expect(
			await text("1 session is waiting: it could not be drawn yet"),
		).toBeTruthy();
		expect(container.textContent).toContain(
			`${NEEDS_RETENTION} The text waits on neod, encrypted, and is deleted on`,
		);
		expect(container.textContent).not.toContain("Anthropic did not answer");
		expect(container.textContent).not.toContain("tries again at");
		const choose = screen.getByRole("link", { name: "Choose Sonnet 5.6" });
		expect(choose.getAttribute("href")).toContain("/memory/storage");
		// what helps is the highlighted button; trying again cannot help here
		expect(choose.className).toContain("btn-primary");
		expect((await button("Try now")).className).toContain("btn-secondary");
		expect(await button("Delete the text now")).toBeTruthy();
	});

	test("refused for data retention with nothing waiting: why nothing is taken", async () => {
		api.memory.projects.get.query.mockResolvedValue(onlyFacts);
		api.memory.draw.status.query.mockResolvedValue(
			drawStatus({ state: "retention" }),
		);
		const { container } = renderMemory("/memory/projects/p-invoice");
		expect(
			await text("Nothing is taken from this project right now"),
		).toBeTruthy();
		expect(container.textContent).toContain(NEEDS_RETENTION);
		expect(
			screen.getByRole("link", { name: "Choose Sonnet 5.6" }).className,
		).toContain("btn-primary");
		api.memory.draw.tryNow.mutate.mockResolvedValue(undefined);
		const again = await button("Try now");
		expect(again.className).toContain("btn-secondary");
		await userEvent.click(again);
		await waitFor(() =>
			expect(api.memory.draw.tryNow.mutate).toHaveBeenCalledWith({
				project: "p-invoice",
			}),
		);
	});

	test("deleting its data names the facts, also those you wrote", async () => {
		renderMemory("/memory/projects/p-invoice");
		await userEvent.click(await button("Delete project data…"));
		const box = await dialog();
		await waitFor(() =>
			expect(box.textContent).toContain(
				"Facts: 4, also those you wrote or said",
			),
		);
	});

	test("deleting its data names the notes and summaries too", async () => {
		api.memory.storage.deleteSize.query.mockResolvedValue({
			sessions: 2,
			bytes: 2048,
			facts: 0,
			notes: 1200,
			summaries: 1,
		});
		renderMemory("/memory/projects/p-invoice");
		await userEvent.click(await button("Delete project data…"));
		const box = await dialog();
		await waitFor(() =>
			expect(box.textContent).toContain("Notes: 1,200 and 1 summary"),
		);
	});
});

describe("a conversation", () => {
	test("lists the facts taken from it and can mark them all wrong", async () => {
		api.memory.conversations.get.query.mockResolvedValue(
			conversation([row(1, { text: "hello" })]),
		);
		api.memory.facts.list.query.mockResolvedValue({
			facts: [fact(), fact({ id: "f-2", text: "Second.", state: "wrong" })],
		});
		api.memory.facts.wrong.mutate.mockResolvedValue(undefined);
		renderMemory("/memory/c/s-pdf");
		expect(await text("Facts from this conversation")).toBeTruthy();
		expect(api.memory.facts.list.query).toHaveBeenCalledWith({
			session: "s-pdf",
		});
		await userEvent.click(await button("Mark all wrong"));
		await waitFor(() =>
			expect(api.memory.facts.wrong.mutate).toHaveBeenCalledWith({
				ids: ["f-hosts"],
			}),
		);
	});
});

describe("a conversation with more facts than a page", () => {
	test("counts them all, and marking all wrong takes every one", async () => {
		api.memory.conversations.get.query.mockResolvedValue(
			conversation([row(1, { text: "hello" })]),
		);
		api.memory.facts.list.query.mockImplementation(
			async (filter: { cursor?: string }) =>
				filter.cursor
					? { facts: [fact({ id: "f-2", text: "Second." })], total: 2 }
					: { facts: [fact()], total: 2, cursor: "1 f-hosts" },
		);
		api.memory.facts.wrong.mutate.mockResolvedValue(undefined);
		renderMemory("/memory/c/s-pdf");
		await userEvent.click(await button("Mark all wrong"));
		await waitFor(() =>
			expect(api.memory.facts.wrong.mutate).toHaveBeenCalledWith({
				ids: ["f-hosts", "f-2"],
			}),
		);
		expect(
			screen.getByRole("region", { name: "Facts from this conversation" })
				.textContent,
		).toContain("Facts from this conversation 2");
	});
});

describe("search", () => {
	test("shows facts and Assistant chats above the conversations, as text", async () => {
		api.memory.search.mutate.mockResolvedValue({
			conversations: [],
			rebuilding: false,
			facts: [fact({ text: "Caddy uses <img src=x> certificates." })],
			chats: [
				{
					chat: "c-nas",
					title: "When does the NAS wake up?",
					at: NOW,
					best: {
						address: "c-nas/1",
						kind: "message",
						text: "the caddy NAS",
						marks: [],
					},
					more: [],
				},
			],
		});
		setSearch({ q: "caddy" });
		const { container } = renderMemory("/memory");
		expect(await text("1 fact")).toBeTruthy();
		expect(screen.getByText("1 Assistant chat")).toBeTruthy();
		expect(
			screen.getByRole("link", { name: /NAS wake up/ }).getAttribute("href"),
		).toBe("/assistant/c-nas");
		expect(container.querySelector("img")).toBeNull();
		expect(screen.queryByText("Nothing found")).toBeNull();
	});

	test("keeps what is only near apart, under Not an exact match", async () => {
		const passage = (
			session: string,
			text: string,
			marks: [number, number][],
		) => ({
			session,
			project: "p-hosts",
			device: "d-laptop",
			title: text,
			at: NOW,
			best: { address: `${session}/1`, kind: "message", text, marks },
			more: [],
		});
		api.memory.search.mutate.mockResolvedValue({
			// the near one comes first from the server: the page keeps it below all the same
			conversations: [
				passage("s-near", "a proxy in front", []),
				passage("s-exact", "caddy in front", [[0, 5]]),
			],
			total: 2,
			rebuilding: false,
			facts: [
				{
					...fact({ id: "f-near", text: "The proxy renews by itself." }),
					nearest: true,
				},
				fact({ id: "f-exact", text: "Caddy renews by itself." }),
			],
			factsTotal: 2,
			chats: [],
			chatsTotal: 0,
		});
		setSearch({ q: "caddy" });
		const { container } = renderMemory("/memory");
		const heading = await screen.findByRole("heading", {
			name: "Not an exact match",
		});
		const links = [...container.querySelectorAll("a.mm-hit")];
		const below = (link: Element) =>
			!!(
				heading.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING
			);
		expect(
			links.map((link) => [link.getAttribute("href"), below(link)]),
		).toEqual([
			["/memory/facts/f-exact", false],
			[expect.stringContaining("s-exact"), false],
			["/memory/facts/f-near", true],
			[expect.stringContaining("s-near"), true],
		]);
		expect(screen.queryByText(/In all:/)).toBeNull();
	});

	test("says how many it found when not all of them are shown", async () => {
		api.memory.search.mutate.mockResolvedValue({
			conversations: [],
			total: 0,
			rebuilding: false,
			facts: [fact({ id: "f-1" })],
			factsTotal: 37,
			chats: [],
			chatsTotal: 24,
		});
		setSearch({ q: "caddy" });
		renderMemory("/memory");
		expect(
			await text("In all: 37 facts, 24 Assistant chats. The best are shown."),
		).toBeTruthy();
		expect(
			screen.queryByRole("heading", { name: "Not an exact match" }),
		).toBeNull();
	});

	test("one fact past the first four is one more fact", async () => {
		api.memory.search.mutate.mockResolvedValue({
			conversations: [],
			rebuilding: false,
			facts: [1, 2, 3, 4, 5].map((n) => fact({ id: `f-${n}` })),
		});
		setSearch({ q: "caddy" });
		renderMemory("/memory");
		expect(await button("1 more fact")).toBeTruthy();
		expect(screen.queryByText("1 more facts")).toBeNull();
	});

	test("the kind filter keeps facts and chats when an answer has none of them", async () => {
		// narrowed to a kind of message, the server answers without facts and chats
		api.memory.search.mutate.mockResolvedValue({
			conversations: [],
			rebuilding: false,
		});
		setSearch({ q: "caddy" });
		renderMemory("/memory");
		expect(await text("Nothing found")).toBeTruthy();
		await userEvent.click(await button("All kinds"));
		expect(screen.getByRole("menuitem", { name: /Facts/ })).toBeTruthy();
		await userEvent.click(
			screen.getByRole("menuitem", { name: /Assistant chats/ }),
		);
		await waitFor(() =>
			expect(api.memory.search.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ kind: "chat" }),
			),
		);
	});
});

describe("deleting in Storage", () => {
	test("by computer says how many facts go and what stays", async () => {
		api.memory.storage.get.query.mockResolvedValue(storageInfo());
		renderMemory("/memory/storage");
		await userEvent.click(await button("By computer"));
		await screen.findByRole("option", { name: "laptop" });
		await userEvent.selectOptions(
			screen.getByRole("combobox", { name: "What to delete" }),
			"d-laptop",
		);
		await userEvent.click(await button("Delete…"));
		const box = await dialog();
		expect(box.textContent).toContain("Facts drawn from them: 4");
		expect(box.textContent).toContain(
			"What you wrote in neod or asked it to remember stays.",
		);
		expect(within(box).getByRole("button", { name: /Delete/ })).toBeTruthy();
	});
});
