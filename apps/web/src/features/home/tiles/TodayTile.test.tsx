import type { NotesDbTodo, NotesDbTodos } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { todayTile } from "./TodayTile";
import "@/test/locale-en-gb";

const api = vi.hoisted(() => ({
	todos: vi.fn(),
	tick: vi.fn(),
	quickAdd: vi.fn(),
	change: vi.fn(),
	/** The listener of the subscription that is open now. */
	listener: undefined as (() => void) | undefined,
	stopped: 0,
	/** True: the subscription says its first word only when the test does. */
	late: false,
}));
const state = vi.hoisted(() => ({
	levels: undefined as { notes: string } | undefined,
	network: "tailscale" as string,
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		notes: {
			db: {
				todos: { query: api.todos },
				tick: { mutate: api.tick },
				quickAdd: { mutate: api.quickAdd },
				change: { mutate: api.change },
				todosChanged: {
					subscribe: (_: unknown, on: { onData: () => void }) => {
						api.listener = on.onData;
						// As neod does: a first word at the start.
						if (!api.late) queueMicrotask(on.onData);
						return { unsubscribe: () => api.stopped++ };
					},
				},
			},
		},
	},
}));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => ({ levels: state.levels, network: state.network }),
}));
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({
		href,
		children,
		className,
	}: {
		href: string;
		children?: ReactNode;
		className?: string;
	}) => (
		<a href={href} className={className}>
			{children}
		</a>
	),
}));

const NOW = Date.parse("2026-12-24T10:00:00Z");

const item = (
	title: string,
	due: string,
	more: Partial<NotesDbTodo> = {},
): NotesDbTodo => ({
	databaseId: "aaaaaaaaaaaa",
	list: "To-dos",
	entryId: `e-${title.replace(/\W/g, "")}`,
	title,
	due: { time: false, start: due },
	overdueDays: 0,
	pageId: null,
	...more,
});

const answer = (more: Partial<NotesDbTodos> = {}): NotesDbTodos => ({
	day: "2026-12-24",
	timeZone: "UTC",
	now: NOW,
	nextChange: NOW + 3_600_000,
	lists: [
		{ id: "aaaaaaaaaaaa", title: "To-dos" },
		{ id: "bbbbbbbbbbbb", title: "House jobs" },
	],
	addsTo: { id: "aaaaaaaaaaaa", title: "To-dos" },
	overdue: [item("Pay the water bill", "2026-12-21", { overdueDays: 3 })],
	today: [
		item("Put out the paper bin", "2026-12-24"),
		item("Water the plants", "2026-12-24", {
			due: { time: true, start: Date.parse("2026-12-24T18:00:00Z") },
			databaseId: "bbbbbbbbbbbb",
			list: "House jobs",
			pageId: "cccccccccccc",
		}),
	],
	week: [item("Check the heating", "2026-12-26")],
	counts: { overdue: 1, today: 2, week: 1 },
	...more,
});

let client: QueryClient;
function show() {
	const Tile = todayTile.component;
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<Tile size="2x2" config={undefined} editing={false} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const field = () =>
	screen.getByRole("textbox", {
		name: "Add a to-do for today",
	}) as HTMLInputElement;
const type = (text: string) =>
	fireEvent.change(field(), { target: { value: text } });
const submit = () =>
	fireEvent.click(screen.getByRole("button", { name: "Add" }));
const online = (value: boolean) => {
	vi.spyOn(navigator, "onLine", "get").mockReturnValue(value);
	act(() => {
		window.dispatchEvent(new Event(value ? "online" : "offline"));
	});
};

beforeEach(() => {
	client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	api.todos.mockReset().mockResolvedValue(answer());
	api.tick.mockReset();
	api.quickAdd.mockReset();
	api.change.mockReset();
	api.listener = undefined;
	api.stopped = 0;
	state.levels = undefined;
	state.network = "tailscale";
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("the Today tile", () => {
	it("is a tile of Notes, large or tall, and arrives tall", () => {
		expect(todayTile).toMatchObject({
			kind: "today",
			title: "Today",
			feature: "notes",
			sizes: ["2x2", "1x2"],
			defaultSize: "1x2",
		});
		expect(todayTile.open(undefined)).toBe("/notes");
	});

	it("shows what is overdue, due today and due next, with the list and when", async () => {
		show();
		await screen.findByText("Pay the water bill");
		expect(screen.getByText("from 2 lists")).toBeTruthy();
		expect(screen.getByText("3")).toBeTruthy();
		expect(
			screen.getByText("to do now · 1 overdue · 1 this week"),
		).toBeTruthy();
		const rows = (name: string) =>
			within(screen.getByRole("list", { name }))
				.getAllByRole("listitem")
				.map((li) => li.textContent);
		expect(rows("Overdue")).toEqual(["Pay the water billTo-dos21 Dec"]);
		expect(rows("Today")).toEqual([
			"Put out the paper binTo-dos",
			"Water the plantsHouse jobs18:00",
		]);
		expect(rows("Next 7 days")).toEqual(["Check the heatingTo-dosSat"]);
		// Every one opens its list with the entry in the panel, one with a page too.
		expect(
			screen
				.getByRole("link", { name: "Water the plants" })
				.getAttribute("href"),
		).toBe("/notes/bbbbbbbbbbbb?entry=e-Watertheplants");
		expect(
			screen
				.getByRole("link", { name: "Pay the water bill" })
				.getAttribute("href"),
		).toBe("/notes/aaaaaaaaaaaa?entry=e-Paythewaterbill");
	});

	it("says times in the server's zone, and a time passed today", async () => {
		api.todos.mockResolvedValue(
			answer({
				timeZone: "Asia/Kolkata",
				overdue: [
					item("Call", "2026-12-24", {
						due: { time: true, start: Date.parse("2026-12-24T03:30:00Z") },
					}),
				],
				today: [],
				week: [],
				counts: { overdue: 1, today: 0, week: 0 },
			}),
		);
		show();
		await screen.findByText("Call");
		expect(screen.getByText("09:00")).toBeTruthy();
	});

	it("says how many more there are than shown", async () => {
		api.todos.mockResolvedValue(
			answer({ counts: { overdue: 1, today: 62, week: 1 } }),
		);
		show();
		const more = await screen.findByRole("link", { name: "+ 60 more" });
		expect(more.getAttribute("href")).toBe("/notes");
	});

	it("says that nothing is due, and keeps the line to add one", async () => {
		api.todos.mockResolvedValue(
			answer({
				overdue: [],
				today: [],
				week: [],
				counts: { overdue: 0, today: 0, week: 0 },
			}),
		);
		show();
		expect(
			await screen.findByText("Nothing is overdue or due in the next 7 days."),
		).toBeTruthy();
		expect(field()).toBeTruthy();
		expect(screen.getByText("Adds to “To-dos”")).toBeTruthy();
	});

	it("says that there is no list yet, and that adding makes one", async () => {
		api.todos.mockResolvedValue(
			answer({
				lists: [],
				addsTo: null,
				overdue: [],
				today: [],
				week: [],
				counts: { overdue: 0, today: 0, week: 0 },
			}),
		);
		show();
		expect(await screen.findByText("No to-do list yet.")).toBeTruthy();
		expect(screen.getByText("Makes a new list “To-dos”")).toBeTruthy();
	});

	it("on a network where Notes is closed says so and asks nothing", () => {
		state.levels = { notes: "hidden" };
		show();
		expect(screen.getByText("Not shown from this network")).toBeTruthy();
		expect(
			screen.getByText(
				"Notes is closed on Tailscale, so your to-dos are not shown here. Change it in Settings › Access by network, from your LAN.",
			),
		).toBeTruthy();
		expect(api.todos).not.toHaveBeenCalled();
		expect(api.listener).toBeUndefined();
	});

	it("view only: shows them, ticks and adds nothing, and says why", async () => {
		state.levels = { notes: "view" };
		show();
		await screen.findByText("Pay the water bill");
		expect(
			screen.getByText("View only from Tailscale · changes need your LAN"),
		).toBeTruthy();
		for (const box of screen.getAllByRole("checkbox"))
			expect((box as HTMLInputElement).disabled).toBe(true);
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("offline: says so, keeps what was typed, ticks and adds nothing", async () => {
		show();
		await screen.findByText("Pay the water bill");
		type("Buy milk");
		online(false);
		expect(
			screen.getByText("Offline: changes need the connection."),
		).toBeTruthy();
		expect(field().value).toBe("Buy milk");
		submit();
		expect(api.quickAdd).not.toHaveBeenCalled();
		for (const box of screen.getAllByRole("checkbox"))
			expect((box as HTMLInputElement).disabled).toBe(true);
		online(true);
		expect(
			screen.queryByText("Offline: changes need the connection."),
		).toBeNull();
	});

	it("could not be read: says so and tries again", async () => {
		api.todos.mockRejectedValueOnce(new Error("boom"));
		show();
		expect(
			await screen.findByText("Your to-dos could not be read."),
		).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByText("Pay the water bill")).toBeTruthy();
	});
});

describe("ticking one off", () => {
	const inverses = [{ op: "entry.set", entry: "e", column: "c", value: null }];
	const tick = () =>
		fireEvent.click(
			screen.getByRole("checkbox", { name: "Done: Pay the water bill" }),
		);

	it("shows the bell and the repeat of a to-do, and opens it in its list", async () => {
		api.todos.mockResolvedValue(
			answer({
				today: [
					item("Water the plants", "2026-12-24", {
						reminder: {
							remind: { before: 0 },
							repeat: { every: "week", days: [4, 7], from: "due" },
						},
					}),
				],
			}),
		);
		show();
		const link = await screen.findByRole("link", { name: "Water the plants" });
		expect(link.getAttribute("href")).toBe(
			"/notes/aaaaaaaaaaaa?entry=e-Watertheplants",
		);
		const row = within(link.closest("li") as HTMLElement);
		expect(row.getByRole("img", { name: "Reminder" })).toBeTruthy();
		expect(row.getByRole("img", { name: "Repeats Thu and Sun" })).toBeTruthy();
	});

	it("names the next one after ticking a repeating to-do", async () => {
		api.tick.mockResolvedValue({
			inverses,
			skipped: [],
			repeated: [
				{
					entryId: "e-Paythewaterbill",
					next: {
						entryId: "n",
						title: "Pay the water bill",
						due: { time: false, start: "2027-01-21" },
					},
				},
			],
		});
		show();
		await screen.findByText("Pay the water bill");
		tick();
		expect(
			await screen.findByText("Done: Pay the water bill. Next one: Thu 21 Jan"),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
	});

	it("ticks it, says so with Undo, and Undo gives back exactly that", async () => {
		api.tick.mockResolvedValue({ inverses, skipped: [] });
		api.change.mockResolvedValue({ inverses: [], skipped: [] });
		show();
		await screen.findByText("Pay the water bill");
		api.todos.mockResolvedValue(answer({ overdue: [] }));
		tick();
		expect(api.tick).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "aaaaaaaaaaaa",
				entryId: "e-Paythewaterbill",
				done: true,
			}),
		);
		expect(await screen.findByText("Done: Pay the water bill")).toBeTruthy();
		await waitFor(() =>
			expect(
				screen.queryByRole("link", { name: "Pay the water bill" }),
			).toBeNull(),
		);
		const reads = api.todos.mock.calls.length;
		fireEvent.click(screen.getByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(api.change).toHaveBeenCalledWith(
				expect.objectContaining({
					id: "aaaaaaaaaaaa",
					commands: inverses,
					undo: true,
				}),
			),
		);
		await waitFor(() =>
			expect(api.todos.mock.calls.length).toBeGreaterThan(reads),
		);
	});

	it("gives the keyboard to the line that Undo brought back", async () => {
		api.tick.mockResolvedValue({ inverses, skipped: [] });
		api.change.mockResolvedValue({ inverses: [], skipped: [] });
		show();
		await screen.findByText("Pay the water bill");
		api.todos.mockResolvedValue(answer({ overdue: [] }));
		tick();
		const undo = await screen.findByRole("button", { name: "Undo" });
		await waitFor(() =>
			expect(
				screen.queryByRole("link", { name: "Pay the water bill" }),
			).toBeNull(),
		);
		api.todos.mockResolvedValue(answer());
		undo.focus();
		fireEvent.click(undo);
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("checkbox", { name: "Done: Pay the water bill" }),
			),
		);
	});

	it("reads once, at the first word of the subscription", async () => {
		api.late = true;
		show();
		await waitFor(() => expect(api.listener).toBeDefined());
		expect(api.todos).not.toHaveBeenCalled();
		act(() => api.listener?.());
		await screen.findByText("Pay the water bill");
		expect(api.todos).toHaveBeenCalledTimes(1);
		api.late = false;
	});

	it("says when Undo left something alone", async () => {
		api.tick.mockResolvedValue({ inverses, skipped: [] });
		api.change.mockResolvedValue({
			inverses: [],
			skipped: [{ message: "Changed on another device since." }],
		});
		show();
		await screen.findByText("Pay the water bill");
		tick();
		fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
		expect(
			await screen.findByText("Changed on another device since."),
		).toBeTruthy();
	});

	it("that fails says which and why, and the box is empty again", async () => {
		api.tick.mockRejectedValue(new Error("This database is in the trash."));
		show();
		await screen.findByText("Pay the water bill");
		const reads = api.todos.mock.calls.length;
		tick();
		expect(
			await screen.findByText("Could not tick “Pay the water bill”"),
		).toBeTruthy();
		expect(screen.getByText("This database is in the trash.")).toBeTruthy();
		await waitFor(() =>
			expect(
				(
					screen.getByRole("checkbox", {
						name: "Done: Pay the water bill",
					}) as HTMLInputElement
				).checked,
			).toBe(false),
		);
		// A list deleted meanwhile: read again.
		expect(api.todos.mock.calls.length).toBeGreaterThan(reads);
	});
});

describe("in the grid", () => {
	it("a finger that rests on the line or a to-do does not start the grid's edit mode", async () => {
		const down = vi.fn();
		const Tile = todayTile.component;
		render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<div onPointerDown={down}>
						<Tile size="2x2" config={undefined} editing={false} />
					</div>
				</ToastProvider>
			</QueryClientProvider>,
		);
		const link = await screen.findByRole("link", {
			name: "Pay the water bill",
		});
		fireEvent.pointerDown(field());
		fireEvent.pointerDown(link);
		expect(down).not.toHaveBeenCalled();
		// Elsewhere it still does.
		fireEvent.pointerDown(screen.getByText("from 2 lists"));
		expect(down).toHaveBeenCalled();
	});

	it("keeps the keyboard in the tile when the ticked line goes", async () => {
		api.tick.mockResolvedValue({ inverses: [], skipped: [] });
		show();
		await screen.findByText("Pay the water bill");
		api.todos.mockResolvedValue(answer({ overdue: [] }));
		const box = screen.getByRole("checkbox", {
			name: "Done: Pay the water bill",
		});
		box.focus();
		fireEvent.click(box);
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("checkbox", { name: "Done: Put out the paper bin" }),
			),
		);
	});
});

describe("adding one", () => {
	const added = (more: object = {}) => ({
		databaseId: "aaaaaaaaaaaa",
		list: "To-dos",
		newList: false,
		inverses: [],
		skipped: [],
		...more,
	});

	it("adds it for the server's day, says into which list and empties the field", async () => {
		// The device thinks it is a week later.
		vi.spyOn(Date, "now").mockReturnValue(NOW + 7 * 86_400_000);
		api.quickAdd.mockResolvedValue(added({ list: "House jobs" }));
		show();
		await screen.findByText("Pay the water bill");
		type("  Buy milk ");
		submit();
		await screen.findByText("Added to “House jobs” for today");
		expect(api.quickAdd).toHaveBeenCalledWith(
			expect.objectContaining({
				title: "Buy milk",
				due: { time: false, start: "2026-12-24" },
			}),
		);
		expect(api.quickAdd.mock.calls[0]?.[0]).not.toHaveProperty("id");
		expect(field().value).toBe("");
	});

	it("says when it made the list", async () => {
		api.quickAdd.mockResolvedValue(added({ newList: true }));
		show();
		await screen.findByText("Pay the water bill");
		// read by something else before the list was there (the Notes tile, or its picture in Add tile)
		client.setQueryData(["notes", "tree"], []);
		type("Buy milk");
		submit();
		expect(
			await screen.findByText("Made the list “To-dos” and added it for today"),
		).toBeTruthy();
		// Notes must not open on the old pages, where the new list is not
		await waitFor(() =>
			expect(client.getQueryState(["notes", "tree"])?.isInvalidated).toBe(true),
		);
	});

	it("that fails keeps what was typed with the reason, and the same request is sent again", async () => {
		api.quickAdd.mockRejectedValueOnce(new Error("Failed to fetch"));
		api.quickAdd.mockResolvedValue(added());
		show();
		await screen.findByText("Pay the water bill");
		type("Buy milk");
		submit();
		expect(
			await screen.findByText("Not added: neod could not be reached."),
		).toBeTruthy();
		expect(field().value).toBe("Buy milk");
		submit();
		await screen.findByText("Added to “To-dos” for today");
		const [first, second] = api.quickAdd.mock.calls;
		expect(second?.[0].commandId).toBe(first?.[0].commandId);
		expect(screen.queryByText(/Not added/)).toBeNull();
	});

	it("keeps what was typed while the tile was away", async () => {
		const first = show();
		await screen.findByText("Pay the water bill");
		type("Buy milk");
		first.unmount();
		show();
		await screen.findByText("Pay the water bill");
		expect(field().value).toBe("Buy milk");
	});

	it("adds nothing when the field is empty", async () => {
		show();
		await screen.findByText("Pay the water bill");
		type("   ");
		submit();
		expect(api.quickAdd).not.toHaveBeenCalled();
	});
});

describe("following changes", () => {
	it("reads again when the server says something changed, and stops listening when gone", async () => {
		const view = show();
		await screen.findByText("Pay the water bill");
		api.todos.mockResolvedValue(
			answer({ overdue: [item("From elsewhere", "2026-12-20")] }),
		);
		act(() => api.listener?.());
		expect(await screen.findByText("From elsewhere")).toBeTruthy();
		view.unmount();
		expect(api.stopped).toBe(1);
	});

	it("reads again at the moment the server named, by the server's clock", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		// The device is two days ahead.
		vi.setSystemTime(NOW + 2 * 86_400_000);
		api.todos.mockResolvedValue(answer({ nextChange: NOW + 60_000 }));
		show();
		await screen.findByText("Pay the water bill");
		const reads = api.todos.mock.calls.length;
		await act(() => vi.advanceTimersByTimeAsync(58_000));
		expect(api.todos.mock.calls.length).toBe(reads);
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(api.todos.mock.calls.length).toBe(reads + 1);
	});
});
