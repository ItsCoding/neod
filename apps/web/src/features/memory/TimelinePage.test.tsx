import "@/test/locale-en-gb";
import {
	MEMORY_TIMELINE_DEFAULTS,
	type MemoryTimeline,
	type MemoryTimelineEntry,
} from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { computer, conversation, project } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";
import { resetTimeline, setTimeline } from "./timeline-store";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

// local times, so that the days are the same wherever the test runs
const at = (day: number, hour = 10, minute = 0) =>
	new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(23, 12); // a Wednesday

type Of<K> = Extract<MemoryTimelineEntry, { kind: K }>;
let serial = 0;
const session = (over: Partial<Of<"session">> = {}): Of<"session"> => ({
	kind: "session",
	at: at(22, 9),
	lastAt: at(22, 10, 30),
	project: "p-invoice",
	device: "d-laptop",
	session: `s-${++serial}`,
	key: `claude-${serial}`,
	title: "Break PDF pages by row",
	tokens: 1200,
	model: "claude-opus-5-6",
	late: null,
	...over,
});
const commit = (over: Partial<Of<"commit">> = {}): Of<"commit"> => ({
	kind: "commit",
	at: at(22, 10),
	project: "p-invoice",
	device: "d-laptop",
	session: null,
	key: null,
	sha: `${++serial}`.padStart(40, "a"),
	added: 12,
	removed: 3,
	files: 2,
	subject: "fix(pdf): break pages by row",
	branch: "main",
	byClaude: false,
	late: null,
	...over,
});

const timeline = (
	entries: MemoryTimelineEntry[],
	over: Partial<MemoryTimeline> = {},
): MemoryTimeline => ({
	entries,
	more: false,
	late: [],
	lost: [],
	silent: [],
	first: at(1),
	...over,
});

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	vi.useFakeTimers({ shouldAdvanceTime: true });
	vi.setSystemTime(NOW);
	mockViewport(true);
	resetTimeline();
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.timeline.settings.query.mockResolvedValue(
		MEMORY_TIMELINE_DEFAULTS,
	);
});
afterEach(() => vi.useRealTimers());

const user = () =>
	userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
const answer = (
	entries: MemoryTimelineEntry[],
	over: Partial<MemoryTimeline> = {},
) => api.memory.timeline.range.query.mockResolvedValue(timeline(entries, over));
const days = () =>
	screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);

describe("the timeline", () => {
	test("days newest first, an empty day is named", async () => {
		answer([
			session({ at: at(21, 9), title: "Older work" }),
			session({ at: at(23, 9), title: "Newer work" }),
		]);
		renderMemory("/memory/timeline");
		await screen.findByText("Newer work");
		expect(days()[0]).toContain("Wednesday, 23 December");
		expect(days()[1]).toContain("Monday, 21 December");
		expect(screen.getByText("Nothing on Tuesday.")).toBeTruthy();
		// the week asked for is Monday to Monday, with the zone its days are meant in
		expect(api.memory.timeline.range.query).toHaveBeenCalledWith({
			from: at(21, 0),
			to: at(28, 0),
			zone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
		});
	});

	test("a session holds its own commits; a commit by hand stands alone", async () => {
		const work = session({ key: "claude-x" });
		answer([
			commit({
				key: "claude-x",
				byClaude: true,
				subject: "feat: in the session",
			}),
			work,
			commit({ subject: "chore: by hand", at: at(22, 15) }),
		]);
		renderMemory("/memory/timeline");
		const own = (await screen.findByText(work.title)).closest("li");
		expect(within(own as HTMLElement).getByText("feat: in the session")).toBe(
			screen.getByText("feat: in the session"),
		);
		expect(screen.getByText("commit by hand")).toBeTruthy();
		expect(screen.getAllByText(/1 session · 2 commits/)).not.toHaveLength(0);
		await user().click(screen.getByRole("button", { name: "chore: by hand" }));
		expect(
			await screen.findByText(/made by hand, without Claude Code/),
		).toBeTruthy();
	});

	test("where commits are counted, the small print says a squash may count lines twice", async () => {
		answer([commit()]);
		renderMemory("/memory/timeline");
		expect(
			await screen.findByText("A squash may count the same lines twice."),
		).toBeTruthy();
	});

	test("without a commit there is nothing to say about lines", async () => {
		answer([session({ title: "Only talk" })]);
		renderMemory("/memory/timeline");
		await screen.findByText("Only talk");
		expect(screen.queryByText(/A squash may count/)).toBeNull();
	});

	test("a busy day is folded and opens", async () => {
		answer(
			Array.from({ length: 9 }, (_, i) =>
				session({ at: at(22, 8 + i), title: `Task ${i}` }),
			),
		);
		renderMemory("/memory/timeline");
		expect(await screen.findByText("Task 8")).toBeTruthy();
		expect(screen.queryByText("Task 0")).toBeNull();
		await user().click(
			screen.getByRole("button", { name: /Show 3 more entries/ }),
		);
		expect(screen.getByText("Task 0")).toBeTruthy();
	});

	test("filters by kind here, by project at neod", async () => {
		answer([session({ title: "A session" }), commit()]);
		renderMemory("/memory/timeline");
		await screen.findByText("A session");
		const u = user();
		await u.click(screen.getByRole("button", { name: "Everything" }));
		await u.click(await screen.findByRole("menuitem", { name: /Commits/ }));
		await waitFor(() => expect(screen.queryByText("A session")).toBeNull());
		expect(screen.getByText("fix(pdf): break pages by row")).toBeTruthy();
		await u.click(screen.getByRole("button", { name: "All projects" }));
		await u.click(
			await screen.findByRole("menuitem", { name: /invoice-tool/ }),
		);
		await waitFor(() =>
			expect(api.memory.timeline.range.query).toHaveBeenLastCalledWith({
				from: at(21, 0),
				to: at(28, 0),
				project: "p-invoice",
				zone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
			}),
		);
		await u.click(screen.getByRole("button", { name: "Clear filters" }));
		expect(await screen.findByText("A session")).toBeTruthy();
	});

	test("a silent computer is said, and its empty days are not days without work", async () => {
		answer([session({ at: at(21, 9) })], {
			silent: [{ device: "d-laptop", since: at(21, 11) }],
		});
		renderMemory("/memory/timeline");
		expect(
			await screen.findByText(/laptop has not delivered since Monday/),
		).toBeTruthy();
		expect(
			screen.getByText(/Tuesday: nothing received\. laptop may still have/),
		).toBeTruthy();
		expect(screen.queryByText(/Nothing on Tuesday/)).toBeNull();
	});

	test("late entries are marked", async () => {
		answer([session({ late: at(23, 9, 58) })], {
			late: [{ device: "d-laptop", count: 1 }],
		});
		renderMemory("/memory/timeline");
		expect(await screen.findByText("Arrived today 09:58")).toBeTruthy();
		expect(
			screen.getByText("laptop was offline and has delivered now"),
		).toBeTruthy();
	});

	test("reports a computer could not keep are said", async () => {
		answer([session()], { lost: [{ device: "d-laptop", count: 12 }] });
		renderMemory("/memory/timeline");
		expect(
			await screen.findByText("laptop could not keep 12 reports"),
		).toBeTruthy();
		// why they waited is not known here: neod may have been away, or have said "later"
		expect(
			screen.getByText(/More reports waited there than it keeps/),
		).toBeTruthy();
		expect(screen.queryByText(/out of reach for so long/)).toBeNull();
	});

	test("a commit opens the conversation at its place", async () => {
		const work = session({ key: "claude-x", session: "s-pdf" });
		answer([
			work,
			commit({ key: "claude-x", byClaude: true, session: "s-pdf" }),
		]);
		api.memory.timeline.place.query.mockResolvedValue({ number: 7 });
		const { router } = renderMemory("/memory/timeline");
		await user().click(
			await screen.findByRole("button", {
				name: /fix\(pdf\): break pages by row/,
			}),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/memory/c/s-pdf/7"),
		);
		expect(api.memory.timeline.place.query).toHaveBeenCalledWith({
			session: "s-pdf",
			at: at(22, 10),
		});
	});

	test("titles, subjects and notes are plain text", async () => {
		const html = '<img src=x onerror="alert(1)">';
		answer([
			session({ title: `${html}a` }),
			commit({ subject: `${html}b` }),
			{
				kind: "note",
				at: at(22, 17),
				id: "n1",
				project: null,
				text: `${html}c`,
			},
		]);
		const { container } = renderMemory("/memory/timeline");
		expect(await screen.findByText(`${html}c`)).toBeTruthy();
		expect(screen.getByText(`${html}a`)).toBeTruthy();
		expect(screen.getByText(`${html}b`)).toBeTruthy();
		expect(container.querySelector("img")).toBeNull();
	});

	const fact = (over: Partial<Of<"fact">> = {}): Of<"fact"> => ({
		kind: "fact",
		at: at(22, 14),
		id: `f-${++serial}`,
		project: "p-invoice",
		factKind: "decision",
		level: "said",
		text: "Page breaks stay between rows",
		...over,
	});

	test("a fact stands on its day with its project and kind; one neod only guessed is marked", async () => {
		const html = '<img src=x onerror="alert(1)">';
		answer([
			session(),
			fact({ text: `${html} a` }),
			fact({ text: "The totals row repeats", level: "guess" }),
		]);
		const { container } = renderMemory("/memory/timeline");
		const row = (await screen.findByText(`${html} a`)).closest("li");
		expect(within(row as HTMLElement).getByText("Decision")).toBeTruthy();
		expect(within(row as HTMLElement).getByText("invoice-tool")).toBeTruthy();
		expect(within(row as HTMLElement).queryByText("A guess")).toBeNull();
		const guessed = screen.getByText("The totals row repeats").closest("li");
		expect(within(guessed as HTMLElement).getByText("A guess")).toBeTruthy();
		expect(screen.getAllByText(/1 session · 2 facts/)).not.toHaveLength(0);
		expect(container.querySelector("img")).toBeNull();
		const u = user();
		await u.click(screen.getByRole("button", { name: "Everything" }));
		await u.click(await screen.findByRole("menuitem", { name: /Facts/ }));
		await waitFor(() =>
			expect(screen.queryByText("Break PDF pages by row")).toBeNull(),
		);
		expect(screen.getByText("The totals row repeats")).toBeTruthy();
	});

	test("a fact links to its page; one nobody confirmed says so", async () => {
		answer([
			fact({ id: "f-said", text: "The gate stays green" }),
			fact({ text: "The beds get cedar", level: "owner" }),
		]);
		renderMemory("/memory/timeline");
		const link = await screen.findByRole("link", {
			name: "The gate stays green",
		});
		expect(link.getAttribute("href")).toBe("/memory/facts/f-said");
		const row = link.closest("li") as HTMLElement;
		expect(within(row).getByText("Not confirmed")).toBeTruthy();
		const owner = screen.getByText("The beds get cedar").closest("li");
		expect(
			within(owner as HTMLElement).queryByText("Not confirmed"),
		).toBeNull();
	});

	test("weeks show a table", async () => {
		answer([session(), commit({ at: at(15, 10) })]);
		renderMemory("/memory/timeline");
		await screen.findByText("Break PDF pages by row");
		await user().click(screen.getByRole("button", { name: "Weeks" }));
		const tables = await screen.findAllByRole("table");
		expect(tables).toHaveLength(2);
		expect(
			within(tables[0] as HTMLElement).getByText("invoice-tool"),
		).toBeTruthy();
		expect(screen.getByText("This week")).toBeTruthy();
		expect(screen.getByText("Last week")).toBeTruthy();
	});

	test("a note is added and deleted", async () => {
		answer([
			{ kind: "note", at: at(22, 17), id: "n1", project: null, text: "little" },
		]);
		api.memory.timeline.noteAdd.mutate.mockResolvedValue({ id: "n2" });
		api.memory.timeline.noteDelete.mutate.mockResolvedValue(undefined);
		renderMemory("/memory/timeline");
		const u = user();
		await u.click(await screen.findByRole("button", { name: "Delete" }));
		expect(api.memory.timeline.noteDelete.mutate).toHaveBeenCalledWith({
			id: "n1",
		});
		await u.click(screen.getByRole("button", { name: "Add a note" }));
		const dialog = await screen.findByRole("dialog");
		await u.type(within(dialog).getByLabelText("Note"), "Order the soil");
		await u.click(within(dialog).getByRole("button", { name: "Add note" }));
		await waitFor(() =>
			expect(api.memory.timeline.noteAdd.mutate).toHaveBeenCalledWith({
				project: null,
				at: expect.any(Number),
				text: "Order the soil",
			}),
		);
		// today: the moment it was written
		const sent = api.memory.timeline.noteAdd.mutate.mock.calls[0]?.[0];
		expect(sent.at - NOW).toBeGreaterThanOrEqual(0);
		expect(sent.at - NOW).toBeLessThan(60_000);
	});

	test("with nothing on it yet, says what will appear", async () => {
		answer([], { first: null });
		renderMemory("/memory/timeline");
		expect(await screen.findByText("Nothing yet")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Add a note" }).length).toBe(
			2,
		);
	});
});

describe("what the timeline touches", () => {
	const spent = {
		from: at(1),
		to: NOW,
		rows: [
			{
				key: "p-invoice",
				tokens: 1_500_000,
				cacheRead: 10,
				costUsd: 4.2,
				limitPart: null,
			},
		],
		total: { tokens: 1_500_000, cacheRead: 10, costUsd: 4.2, unpriced: 0 },
	};

	test("a project says its last 30 days and leads to its timeline", async () => {
		api.memory.projects.get.query.mockResolvedValue(project());
		api.memory.usage.spend.query.mockResolvedValue(spent);
		answer([session(), commit()]);
		const { router } = renderMemory("/memory/projects/p-invoice");
		const card = await screen.findByRole("region", { name: "Last 30 days" });
		expect(await within(card).findByText("1.5 M")).toBeTruthy();
		expect(within(card).getByText("≈ $4.2, estimate")).toBeTruthy();
		expect(card.textContent).toContain(
			"A squash may count the same lines twice.",
		);
		await user().click(
			within(card).getByRole("button", { name: "Timeline of this project" }),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/memory/timeline"),
		);
		await waitFor(() =>
			expect(api.memory.timeline.range.query).toHaveBeenLastCalledWith(
				expect.objectContaining({ project: "p-invoice" }),
			),
		);
	});

	test("the list of projects says the tokens of 30 days", async () => {
		api.memory.usage.spend.query.mockResolvedValue(spent);
		renderMemory("/memory/projects");
		expect(await screen.findByText("Tokens, 30 days")).toBeTruthy();
		expect(await screen.findByText("1.5 M")).toBeTruthy();
	});

	test("a conversation opened from the timeline leads back to it", async () => {
		setTimeline({ origin: "timeline" });
		api.memory.conversations.get.query.mockResolvedValue(conversation([]));
		renderMemory("/memory/c/s-pdf");
		expect(await screen.findByRole("link", { name: "Timeline" })).toBeTruthy();
	});
});
