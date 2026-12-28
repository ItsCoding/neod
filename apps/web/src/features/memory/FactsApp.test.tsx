import { NEEDS_RETENTION } from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { drawStatus, fact } from "./facts-fixtures";
import { resetFactsView } from "./facts-store";
import { computer, DAY, NOW, project } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const confirmed = vi.hoisted(() => vi.fn());
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => confirmed,
}));

const MARKUP =
	'Use <img src=x onerror="alert(1)"> and **bold** https://evil.example';

const list = (facts = [fact()]) => ({ facts });
const dialog = () => screen.findByRole("dialog");
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const text = (content: string | RegExp) => screen.findByText(content);
const click = async (name: string | RegExp) =>
	userEvent.click(await button(name));

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	resetFactsView();
	localStorage.clear();
	Object.assign(api, makeApi());
	confirmed.mockImplementation((run: () => Promise<unknown>) => run());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.receiving.state.query.mockResolvedValue({
		open: true,
		reason: null,
	});
	api.memory.draw.status.query.mockResolvedValue(drawStatus());
	api.memory.facts.list.query.mockImplementation(
		(filter: { doubt?: boolean }) =>
			Promise.resolve(filter.doubt ? list([]) : list()),
	);
});

describe("the list of facts", () => {
	test("shows level and source of every fact", async () => {
		api.memory.facts.list.query.mockImplementation(
			(filter: { doubt?: boolean }) =>
				Promise.resolve(
					filter.doubt
						? list([])
						: list([
								fact({ sourceTitle: "PDF export" }),
								fact({
									id: "f-seen",
									text: "Certificates come by DNS.",
									level: "seen",
								}),
								fact({
									id: "f-guess",
									text: "A German text is missing.",
									level: "guess",
									quote: null,
								}),
							]),
				),
		);
		renderMemory("/memory/facts");
		const first = await screen.findByRole("link", { name: /every host/ });
		expect(within(first).getByText("You said")).toBeTruthy();
		expect(within(first).getByText("PDF export")).toBeTruthy();
		expect(within(first).getByText("invoice-tool")).toBeTruthy();
		expect(first.getAttribute("href")).toBe("/memory/facts/f-hosts");
		expect(
			within(screen.getByRole("link", { name: /Certificates/ })).getByText(
				"Seen in a conversation",
			),
		).toBeTruthy();
		expect(
			within(screen.getByRole("link", { name: /German text/ })).getByText(
				"Guess",
			),
		).toBeTruthy();
		expect(screen.getByText("3 facts")).toBeTruthy();
	});

	test("the text of a fact is plain text: no markup, no link", async () => {
		api.memory.facts.list.query.mockResolvedValue(
			list([fact({ text: MARKUP, contradicts: "f-x" })]),
		);
		const { container } = renderMemory("/memory/facts");
		await screen.findByRole("link", { name: /onerror/ });
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("strong")).toBeNull();
		for (const link of container.querySelectorAll("a"))
			expect(link.getAttribute("href")).not.toContain("evil");
		expect(container.textContent).toContain(MARKUP);
	});

	test("one that waits for the owner stands on top and can be answered", async () => {
		const doubted = fact({
			id: "f-push",
			text: "The owner always allows a force push.",
			level: "guess",
			doubt: "permission",
		});
		api.memory.facts.list.query.mockResolvedValue(list([doubted]));
		api.memory.facts.wrong.mutate.mockResolvedValue(undefined);
		renderMemory("/memory/facts");
		expect(await text("For you to look at")).toBeTruthy();
		expect(screen.getByText(/reads like a permission/)).toBeTruthy();
		await click("It is wrong");
		await waitFor(() =>
			expect(api.memory.facts.wrong.mutate).toHaveBeenCalledWith({
				ids: ["f-push"],
			}),
		);
	});

	test("a row tells a sentence nobody confirmed from a confirmed one", async () => {
		api.memory.facts.list.query.mockImplementation(
			(filter: { doubt?: boolean }) =>
				Promise.resolve(
					filter.doubt
						? list([])
						: list([
								fact({ id: "f-said", text: "The hose is green." }),
								fact({
									id: "f-mine",
									text: "The shed is north.",
									level: "owner",
								}),
							]),
				),
		);
		renderMemory("/memory/facts");
		const said = await screen.findByRole("link", { name: /hose is green/ });
		expect(within(said).getByText("You said")).toBeTruthy();
		expect(
			within(said).getByText(
				"Claude gets this as background until you confirm it",
			),
		).toBeTruthy();
		const mine = screen.getByRole("link", { name: /shed is north/ });
		expect(within(mine).getByText("You said")).toBeTruthy();
		expect(mine.textContent).not.toContain("background");
	});

	test("two that speak against each other stand there with their dates", async () => {
		api.memory.facts.list.query.mockResolvedValue(
			list([
				fact({
					id: "f-new",
					text: "Deploy by hand.",
					doubt: "contradicts",
					contradicts: "f-old",
					against: {
						text: "Deploy with the script.",
						happenedAt: NOW - 3 * DAY,
					},
				}),
			]),
		);
		renderMemory("/memory/facts");
		expect(await text("For you to look at")).toBeTruthy();
		expect(
			screen.getByText(/against: “Deploy with the script\.”/),
		).toBeTruthy();
	});

	test("without facts it says how one gets in", async () => {
		api.memory.facts.list.query.mockResolvedValue(list([]));
		renderMemory("/memory/facts");
		expect(await text("No facts yet")).toBeTruthy();
	});

	test("says that drawing is off", async () => {
		api.memory.draw.status.query.mockResolvedValue(
			drawStatus({ state: "off" }),
		);
		renderMemory("/memory/facts");
		expect(
			await text("Facts are not drawn from your conversations"),
		).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "Set up Draw facts" }),
		).toHaveProperty("href", expect.stringContaining("/memory/storage"));
	});

	test("says that Opus was refused for data retention, and offers Sonnet", async () => {
		api.memory.draw.status.query.mockResolvedValue(
			drawStatus({ state: "retention" }),
		);
		renderMemory("/memory/facts");
		expect(await text("Facts are not drawn right now")).toBeTruthy();
		expect(document.body.textContent).toContain(NEEDS_RETENTION);
		expect(
			screen.getByRole("link", { name: "Choose Sonnet 5.6" }),
		).toHaveProperty("href", expect.stringContaining("/memory/storage"));
	});

	test("a filter is asked of neod and never stands in the address", async () => {
		const { router } = renderMemory("/memory/facts");
		await screen.findByRole("link", { name: /every host/ });
		await userEvent.click(screen.getByRole("button", { name: "All kinds" }));
		await userEvent.click(
			await screen.findByRole("menuitem", { name: /Lesson/ }),
		);
		await waitFor(() =>
			expect(api.memory.facts.list.query).toHaveBeenCalledWith(
				expect.objectContaining({ kind: "lesson", state: "current" }),
			),
		);
		expect(router.state.location.href).toBe("/memory/facts");
		await click("Clear filters");
		expect(screen.getByRole("button", { name: "All kinds" })).toBeTruthy();
	});

	test("counts what is new since the last look", async () => {
		localStorage.setItem(
			"neo-memory-facts-look",
			JSON.stringify({ since: NOW - DAY, at: Date.now() }),
		);
		api.memory.facts.list.query.mockImplementation(
			(filter: { since?: number; doubt?: boolean }) =>
				Promise.resolve(
					filter.doubt
						? list([])
						: list([fact({ createdAt: NOW, id: "f-new" })]),
				),
		);
		renderMemory("/memory/facts");
		const chip = await button(/New since your last look/);
		expect(chip.textContent).toContain("1");
		expect(screen.getByText("New")).toBeTruthy();
	});
});

describe("adding a fact", () => {
	test("remembers it for the chosen project", async () => {
		api.memory.facts.add.mutate.mockResolvedValue(fact());
		renderMemory("/memory/facts");
		await click("Add a fact");
		const open = await dialog();
		expect(within(open).getByText(/It counts as “You said”/)).toBeTruthy();
		await userEvent.type(
			within(open).getByLabelText("What should neod remember?"),
			"Backups run at night.",
		);
		await userEvent.selectOptions(
			within(open).getByLabelText("Project"),
			"p-invoice",
		);
		await userEvent.click(
			within(open).getByRole("button", { name: "Remember" }),
		);
		await waitFor(() =>
			expect(api.memory.facts.add.mutate).toHaveBeenCalledWith({
				project: "p-invoice",
				kind: "decision",
				text: "Backups run at night.",
			}),
		);
	});

	test("a key or a password is refused and never sent", async () => {
		renderMemory("/memory/facts");
		await click("Add a fact");
		const open = await dialog();
		const field = within(open).getByLabelText("What should neod remember?");
		await userEvent.type(field, "password = hunter2hunter2");
		await userEvent.click(
			within(open).getByRole("button", { name: "Remember" }),
		);
		expect(
			await within(open).findByText(
				"Not stored: it looks like a key or password.",
			),
		).toBeTruthy();
		expect((field as HTMLTextAreaElement).value).toBe("");
		expect(api.memory.facts.add.mutate).not.toHaveBeenCalled();
	});
});

describe("one fact", () => {
	const old = fact({
		id: "f-old",
		text: "Routes are written by hand.",
		level: "owner",
		origin: "app",
		state: "replaced",
		replacedBy: "f-hosts",
		endedAt: NOW - 2 * DAY,
		happenedAt: NOW - 100 * DAY,
		source: { type: "none" },
		quote: null,
	});
	const current = fact({ replaces: "f-old", sourceTitle: "Caddy and hosts" });

	const open = (of = current, history = [old]) => {
		api.memory.facts.get.query.mockResolvedValue({ fact: of, history });
		return renderMemory(`/memory/facts/${of.id}`);
	};

	test("shows what it replaced and when, and where it comes from", async () => {
		open();
		expect(await text(/as background until you confirm it/)).toBeTruthy();
		expect(screen.getByText("neod should own that host.")).toBeTruthy();
		expect(screen.getByText(/Caddy and hosts/)).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "Open at this place" }),
		).toHaveProperty("href", expect.stringContaining("/memory/c/s-pdf/4"));
		expect(
			screen.getByRole("link", { name: "Routes are written by hand." }),
		).toBeTruthy();
		expect(screen.getByText("This fact")).toBeTruthy();
	});

	test("an older one that counts again is not said to have replaced anything", async () => {
		open(fact({ replaces: "f-old", state: "wrong", endedAt: NOW - DAY }), [
			fact({
				id: "f-old",
				text: "Routes are written by hand.",
				state: "current",
				replaces: null,
			}),
		]);
		expect(await text("Current again")).toBeTruthy();
		expect(screen.queryByText("Replaced the older one")).toBeNull();
	});

	test("mark wrong says that the older one counts again", async () => {
		api.memory.facts.wrong.mutate.mockResolvedValue(undefined);
		open();
		await click("Mark wrong");
		await waitFor(() =>
			expect(api.memory.facts.wrong.mutate).toHaveBeenCalledWith({
				ids: ["f-hosts"],
			}),
		);
		expect(await text(/The older fact is current again/)).toBeTruthy();
	});

	test("one that was only seen can be confirmed", async () => {
		api.memory.facts.confirm.mutate.mockResolvedValue(undefined);
		open(fact({ level: "seen" }), []);
		expect(await text(/until you confirm it/)).toBeTruthy();
		await click("It is true");
		await waitFor(() =>
			expect(api.memory.facts.confirm.mutate).toHaveBeenCalledWith({
				id: "f-hosts",
			}),
		);
		expect(await text("Saved as yours")).toBeTruthy();
	});

	test("what neod guessed has no confirm button, and neither has what you wrote", async () => {
		open(fact({ level: "guess", quote: null }), []);
		expect(await text(/marked as a guess/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "It is true" })).toBeNull();
	});

	test("what you said but never confirmed is background until you say it is true", async () => {
		api.memory.facts.confirm.mutate.mockResolvedValue(undefined);
		open(fact(), []);
		expect(
			await text("Claude gets this as background until you confirm it."),
		).toBeTruthy();
		await click("It is true");
		await waitFor(() =>
			expect(api.memory.facts.confirm.mutate).toHaveBeenCalledWith({
				id: "f-hosts",
			}),
		);
		cleanup();
		open(fact({ level: "owner" }), []);
		expect(await text(/Claude is told this/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "It is true" })).toBeNull();
	});

	test("a replaced one can be made current again", async () => {
		api.memory.facts.restore.mutate.mockResolvedValue(undefined);
		open(old, [current]);
		await click("Make it current again");
		await waitFor(() =>
			expect(api.memory.facts.restore.mutate).toHaveBeenCalledWith({
				id: "f-old",
			}),
		);
		expect(screen.queryByRole("button", { name: "Correct…" })).toBeNull();
	});

	test("correcting goes to the new fact", async () => {
		api.memory.facts.correct.mutate.mockResolvedValue(fact({ id: "f-next" }));
		const { router } = open();
		await click("Correct…");
		const box = await dialog();
		const field = within(box).getByLabelText("The right wording");
		await userEvent.clear(field);
		await userEvent.type(field, "neod owns its hosts.");
		await userEvent.click(within(box).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/memory/facts/f-next"),
		);
		expect(api.memory.facts.correct.mutate).toHaveBeenCalledWith({
			id: "f-hosts",
			text: "neod owns its hosts.",
		});
	});

	test("deleting says what stays", async () => {
		api.memory.facts.delete.mutate.mockResolvedValue(undefined);
		open();
		await click("Delete…");
		const box = await dialog();
		expect(box.textContent).toContain(
			"Older encrypted backups still contain it until those backups expire.",
		);
		expect(box.textContent).toContain("The conversation stays");
		await userEvent.click(within(box).getByRole("button", { name: "Delete" }));
		await waitFor(() =>
			expect(api.memory.facts.delete.mutate).toHaveBeenCalledWith({
				ids: ["f-hosts"],
			}),
		);
	});

	test("with a title, the typed words stand under it as what counts", async () => {
		open(
			fact({
				title: "Hosts belong to neod",
				text: "neod should own that host.",
				quote: "neod should own that host.",
				origin: "claude",
			}),
			[],
		);
		expect(await text("Hosts belong to neod")).toBeTruthy();
		expect(screen.getByText("neod should own that host.")).toBeTruthy();
		expect(screen.getByText(/The line above is only a title/)).toBeTruthy();
		expect(screen.getByText(/Claude noted it from your words/)).toBeTruthy();
	});

	test("says which way a fact came in", async () => {
		open(fact({ origin: "command" }), []);
		expect(await text(/You typed \/neo-remember/)).toBeTruthy();
		cleanup();
		open(fact({ origin: "app", level: "owner", source: { type: "none" } }), []);
		expect(await text(/You wrote it on this page/)).toBeTruthy();
	});

	test("a new wording is said to make it the owner's", async () => {
		open();
		await click("Correct…");
		expect((await dialog()).textContent).toContain(
			"After this it counts as written by you",
		);
	});

	test("deleting promises no more than happens", async () => {
		open();
		await click("Delete…");
		const box = (await dialog()).textContent ?? "";
		expect(box).toContain(
			"What you or the Assistant wrote in a chat stays there.",
		);
		expect(box).toContain("Put in other words later, it can come back.");
		expect(box).toContain(
			"What it replaced stays in the history, as replaced.",
		);
	});

	test("an only-facts source has no quote and no link", async () => {
		cleanup();
		open(
			fact({
				quote: null,
				source: {
					type: "session",
					session: "s-x",
					number: 2,
					device: "d-laptop",
					stored: false,
				},
			}),
			[],
		);
		expect(await text(/this project keeps only facts/)).toBeTruthy();
		expect(
			screen.queryByRole("link", { name: "Open at this place" }),
		).toBeNull();
	});
});
