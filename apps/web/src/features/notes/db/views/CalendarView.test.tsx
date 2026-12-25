import {
	type DbCommand,
	type DbEntry,
	type DbSchema,
	type DbView,
	instantOf,
	orderBetween,
} from "@neo/shared";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi } from "../../fake-api";
import { NotesApiContext } from "../../queries";
import type { CellContext } from "../CellValue";
import { DatabasePage } from "../DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "../fake-db-api";
import type { DbSnapshot, DbStore } from "../store";
import { stepOrder } from "./step-order";

const DUE = "due000000001";
const NEXT = "next00000001";
const STATUS = "status000001";
const OPEN = "open00000001";
const CAL = "calendar0001";
const TABLE = "table0000001";
const ZONE = "Europe/Berlin";

const columns: DbSchema["columns"] = [
	{
		id: STATUS,
		name: "Status",
		type: "choice",
		options: [{ id: OPEN, name: "Open", colour: "orange" }],
	},
	{ id: DUE, name: "Due", type: "date" },
];
const calendar: DbView = {
	id: CAL,
	name: "Calendar",
	kind: "calendar",
	dateBy: DUE,
};
const table: DbView = { id: TABLE, name: "Table", kind: "table" };

let sort: string | null = null;
const entry = (
	title: string,
	start?: string | number,
	end?: string | number,
) => {
	sort = orderBetween(sort, null);
	return fakeEntry(
		title,
		start === undefined
			? {}
			: {
					[DUE]: {
						time: typeof start === "number",
						start,
						...(end === undefined ? {} : { end }),
					},
				},
		sort,
	);
};
const house = () => [
	entry("Gutters", "2026-12-22"),
	entry("Tap", "2026-12-24"),
	entry("Holiday", "2026-12-26", "2027-01-05"),
	entry("Call", instantOf("2026-12-15", "09:30", ZONE)),
	entry("Someday"),
];

let api: FakeNotesDbApi;

async function mount(
	options: {
		readOnly?: boolean;
		views?: DbView[];
		columns?: DbSchema["columns"];
		entries?: DbEntry[];
		rangeLimit?: number;
		roles?: DbSchema["roles"];
	} = {},
) {
	sort = null;
	api = new FakeNotesDbApi(
		{
			titleName: "Name",
			columns: options.columns ?? columns,
			views: options.views ?? [calendar, table],
			roles: options.roles ?? {},
		},
		options.entries ?? house(),
	);
	api.zone = ZONE;
	if (options.rangeLimit) api.rangeLimit = options.rangeLimit;
	const notes = new FakeNotesApi();
	notes.db = api;
	const view = render(
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage
					id={DB_ID}
					name="Jobs"
					pages={[]}
					readOnly={options.readOnly ?? false}
				/>
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await screen.findByRole("tab", {
		name: (options.views ?? [calendar])[0]?.name,
	});
	return view;
}

const press = async (name: string | RegExp) =>
	userEvent.click(await screen.findByRole("button", { name }));
const title = () => screen.getByTestId("cal-title").textContent;
const cell = (day: string) =>
	document.querySelector(`[data-day="${day}"]`) as HTMLElement;
const chip = (name: string, at = 0) =>
	screen.getAllByRole("button", { name: `Open ${name}` })[at] as HTMLElement;
const chips = () =>
	[...document.querySelectorAll<HTMLElement>("[data-card]")].map(
		(e) => e.textContent,
	);
const due = (name: string) =>
	api.entryList().find((e) => e.title === name)?.values[DUE];
const changes = () =>
	api
		.called<{ commands: DbCommand[] }>("change")
		.map((c) => c.commands.map((x) => x.op));
const shown = () => waitFor(() => expect(chips()).toContain("Tap"));

let under: Element | null = null;
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
	mockViewport(true);
	// A week that starts on Monday.
	vi.spyOn(navigator, "language", "get").mockReturnValue("de-DE");
	under = null;
	document.elementFromPoint = () => under;
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const pointer = (
	type: "pointerDown" | "pointerMove" | "pointerUp",
	target: Element | Window,
	x: number,
) =>
	fireEvent[type](target, {
		button: 0,
		pointerId: 1,
		pointerType: "mouse",
		clientX: x,
		clientY: 10,
	});
const pickUp = (name: string) => {
	pointer("pointerDown", chip(name), 0);
	pointer("pointerMove", window, 30);
};
const dropOn = (day: string | null) => {
	under = day ? cell(day) : document.body;
	pointer("pointerMove", window, 60);
	pointer("pointerUp", window, 60);
};
const moveTo = async (name: string, day: string) => {
	fireEvent.contextMenu(chip(name));
	await press("Move to…");
	await userEvent.click(
		within(screen.getByRole("dialog", { name: `Move ${name}` })).getByRole(
			"button",
			{ name: day },
		),
	);
};

describe("a calendar", () => {
	it("shows the month of today with each entry on its days", async () => {
		const view = await mount();
		await shown();
		expect(title()).toBe("Dec 2026");
		expect(document.querySelectorAll("[data-day]")).toHaveLength(35);
		// Over the edge of a week and of the month: a piece in each week.
		expect(chips().filter((c) => c === "Holiday")).toHaveLength(2);
		expect(chips()).toContain("09:30 Call");
		expect(chip("Tap").className).toContain("db-cal-ev");
		expect(
			screen.getByRole("button", { name: "1 without a date" }),
		).toBeTruthy();
		expect(
			cell("2026-12-24").querySelector('[aria-current="date"]'),
		).toBeTruthy();
		expect((await axe(view.container)).violations).toEqual([]);
		await userEvent.click(chip("Tap"));
		expect(
			(await screen.findByRole("dialog", { name: "Entry in Jobs" }))
				.textContent,
		).toContain("Tap");
	});

	it("shows the bell and the repeat sign of a to-do, also to a screen reader", async () => {
		await mount({
			columns: [
				...columns,
				{ id: "remindaaaaaa", name: "Reminder", type: "reminder" },
			],
			roles: { reminder: { column: "remindaaaaaa" } },
			entries: [
				fakeEntry("Plants", {
					[DUE]: { start: "2026-12-24" },
					remindaaaaaa: {
						remind: { before: 0 },
						repeat: { every: "day", from: "due" },
					},
				}),
			],
		});
		const plants = await screen.findByRole("button", { name: "Open Plants" });
		expect(plants.querySelector('[aria-label="Reminder"]')).toBeTruthy();
		expect(plants.querySelector('[aria-label="Repeats daily"]')).toBeTruthy();
		expect(plants.getAttribute("aria-description")).toContain(
			"Reminder, Repeats daily",
		);
	});

	it("goes on, back and to today, and shows a week", async () => {
		await mount();
		await shown();
		await press("Later");
		expect(title()).toBe("Jan 2027");
		await waitFor(() => expect(chips()).toEqual(["Holiday", "Holiday"]));
		await press("Earlier");
		await press("Earlier");
		expect(title()).toBe("Nov 2026");
		await press("Today");
		await shown();
		await press("Week");
		await waitFor(() => expect(title()).toBe("21 – 27 Dec 2026"));
		expect(document.querySelectorAll("[data-day]")).toHaveLength(7);
		expect(changes()).toEqual([["view.change"]]);
		await press("Later");
		expect(title()).toBe("28 Dec 2026 – 3 Jan 2027");
	});

	it("adds an entry on a day and opens it", async () => {
		await mount();
		await shown();
		await press("New entry on Friday 18 December");
		await screen.findByRole("dialog", { name: "Entry in Jobs" });
		await waitFor(() =>
			expect(
				api.entryList().find((e) => e.title === "New entry")?.values[DUE],
			).toEqual({ time: false, start: "2026-12-18" }),
		);
	});

	it("drags an entry to another day, its end with it, and one undo takes it back", async () => {
		await mount({
			entries: [
				entry("Tap", "2026-12-24"),
				entry("Trip", "2026-12-01", "2026-12-03"),
			],
		});
		await shown();
		pickUp("Trip");
		dropOn("2026-12-08");
		await waitFor(() =>
			expect(due("Trip")).toEqual({
				time: false,
				start: "2026-12-08",
				end: "2026-12-10",
			}),
		);
		expect(changes()).toEqual([["entry.set"]]);
		await press("Undo");
		await waitFor(() =>
			expect(due("Trip")).toEqual({
				time: false,
				start: "2026-12-01",
				end: "2026-12-03",
			}),
		);
	});

	it("keeps the time of day of a dragged entry", async () => {
		await mount();
		await shown();
		pickUp("Call");
		dropOn("2026-12-17");
		await waitFor(() =>
			expect(due("Call")).toEqual({
				time: true,
				start: instantOf("2026-12-17", "09:30", ZONE),
			}),
		);
	});

	it("changes nothing after Escape, a drop outside or on the same day", async () => {
		await mount();
		await shown();
		pickUp("Tap");
		under = cell("2026-12-17");
		pointer("pointerMove", window, 50);
		fireEvent.keyDown(window, { key: "Escape" });
		pointer("pointerUp", window, 50);
		pickUp("Tap");
		dropOn(null);
		pickUp("Tap");
		dropOn("2026-12-24");
		expect(changes()).toEqual([]);
	});

	it("ends a drag with a message when another window moves the entry", async () => {
		const entries = house();
		await mount({ entries });
		await shown();
		pickUp("Tap");
		act(() =>
			api.remote([
				{
					op: "entry.set",
					entry: (entries[1] as DbEntry).id,
					column: DUE,
					value: { time: false, start: "2026-12-10" },
				},
			]),
		);
		await screen.findByText("This was changed meanwhile.");
		dropOn("2026-12-17");
		expect(changes()).toEqual([]);
	});

	it("moves by Move to, from a day of another month", async () => {
		await mount();
		await shown();
		await moveTo("Tap", "31 December 2026");
		await waitFor(() =>
			expect(due("Tap")).toEqual({ time: false, start: "2026-12-31" }),
		);
		await screen.findByText("Moved to 31 Dec");
	});

	it("lists the entries without a date and gives one a day", async () => {
		await mount();
		await shown();
		await press("1 without a date");
		await press("Give Someday a day");
		await userEvent.click(
			within(screen.getByRole("dialog", { name: "Move Someday" })).getByRole(
				"button",
				{ name: "18 December 2026" },
			),
		);
		await waitFor(() => expect(chips()).toContain("Someday"));
		expect(due("Someday")).toEqual({ time: false, start: "2026-12-18" });
		expect(screen.queryByRole("button", { name: /without a date/ })).toBeNull();
	});

	it("says how many more a full day has, and shows them", async () => {
		await mount({
			entries: ["Tap", "B", "C", "D", "E"].map((t) => entry(t, "2026-12-24")),
		});
		await shown();
		expect(chips()).toEqual(["Tap", "B"]);
		await press("3 more on Thursday 24 December");
		const all = screen.getByRole("dialog", { name: "Thursday 24 December" });
		expect(within(all).getAllByRole("button", { name: /^Open / })).toHaveLength(
			5,
		);
	});

	it("says when a month has more than neod gives", async () => {
		await mount({ rangeLimit: 2 });
		await waitFor(() => expect(chips()).toContain("09:30 Call"));
		expect(
			screen.getByText(/Only the first 2 entries of this month are shown/)
				.textContent,
		).toContain("up to 22 Dec");
	});

	it("keeps the view's filter and the search", async () => {
		await mount();
		await shown();
		await press("Search in this database");
		await userEvent.keyboard("Gut");
		await waitFor(() => expect(chips()).toEqual(["Gutters"]));
	});

	it("asks for the date column, and offers to make one", async () => {
		await mount({ views: [{ ...calendar, dateBy: undefined }] });
		await press("Show by Due");
		await shown();
		expect(changes()).toEqual([["view.change"]]);
	});

	it("says that its column is gone and adds another", async () => {
		await mount({
			columns: [columns[0] as DbSchema["columns"][number]],
		});
		await screen.findByText(/column this calendar used was deleted/);
		await press("Add a “Date” column");
		await waitFor(() =>
			expect(changes()).toEqual([["column.add", "view.change"]]),
		);
		await waitFor(() =>
			expect(document.querySelectorAll("[data-day]")).toHaveLength(35),
		);
	});

	it("can be added with + and changed to from another view", async () => {
		await mount({ views: [table] });
		await press("Add a view");
		await userEvent.click(
			await screen.findByRole("menuitem", { name: "Calendar" }),
		);
		await press("Show by Due");
		await shown();
		await screen.findByRole("tab", { name: "Calendar", selected: true });
	});

	it("moves nothing for somebody who may only look", async () => {
		await mount({ readOnly: true });
		await shown();
		expect(screen.queryByRole("button", { name: /^New entry on/ })).toBeNull();
		pickUp("Tap");
		dropOn("2026-12-17");
		fireEvent.contextMenu(chip("Tap"));
		const move = await screen.findByRole("button", { name: "Move to…" });
		expect((move as HTMLButtonElement).disabled).toBe(true);
		expect(screen.getByText("You can only look here.")).toBeTruthy();
		expect(changes()).toEqual([]);
	});

	it("says when another month cannot be read without a connection", async () => {
		await mount({ rangeLimit: 3 });
		await waitFor(() => expect(chips()).toContain("09:30 Call"));
		act(() => api.online(false));
		await press("Later");
		await screen.findByText("This month cannot be read without a connection.");
	});

	it("works out another month offline when all entries are here", async () => {
		await mount();
		await shown();
		act(() => api.online(false));
		await press("Later");
		await waitFor(() => expect(chips()).toEqual(["Holiday", "Holiday"]));
		expect(screen.queryByRole("button", { name: /^New entry on/ })).toBeNull();
	});

	it("is moved through with the arrows", async () => {
		await mount();
		await shown();
		const day = (name: string) =>
			screen.getByRole("button", { name: new RegExp(`^${name}(,|$)`) });
		day("Thursday 24 December").focus();
		await userEvent.keyboard("{ArrowRight}{ArrowDown}");
		expect(document.activeElement).toBe(day("Friday 1 January"));
		await userEvent.keyboard("{ArrowDown}");
		await waitFor(() => expect(title()).toBe("Jan 2027"));
		await waitFor(() =>
			expect(document.activeElement).toBe(day("Friday 8 January")),
		);
	});

	it("goes through its entries by date in the panel", async () => {
		await mount();
		await shown();
		await userEvent.click(chip("Gutters"));
		const panel = await screen.findByRole("dialog", { name: "Entry in Jobs" });
		await userEvent.click(
			within(panel).getByRole("button", { name: "Next entry" }),
		);
		await waitFor(() => expect(panel.textContent).toContain("Tap"));
	});

	it("on a phone shows dots, and the list of the chosen day", async () => {
		mockViewport(false);
		await mount();
		await screen.findByRole("button", { name: "Open Tap" });
		expect(document.querySelectorAll("[data-card]")).toHaveLength(0);
		await press("Tuesday 15 December, 1 entry");
		await screen.findByRole("button", { name: "Open Call" });
		expect(screen.queryByRole("button", { name: "Open Tap" })).toBeNull();
		await press("Move Call to…");
		await userEvent.click(
			within(screen.getByRole("dialog", { name: "Move Call" })).getByRole(
				"button",
				{ name: "16 December 2026" },
			),
		);
		await waitFor(() =>
			expect(due("Call")).toEqual({
				time: true,
				start: instantOf("2026-12-16", "09:30", ZONE),
			}),
		);
		await press("Week");
		await screen.findByRole("button", { name: "Open Gutters" });
	});

	const full = () =>
		["Tap", "B", "C", "D", "E"].map((t) => entry(t, "2026-12-24"));

	it("says on the days after the cut that not all entries are shown", async () => {
		await mount({ rangeLimit: 2 });
		await waitFor(() => expect(chips()).toContain("09:30 Call"));
		const rest = "Not all entries of Thursday 24 December are shown";
		await press(rest);
		const popup = screen.getByRole("dialog", { name: "Thursday 24 December" });
		expect(popup.textContent).toContain(
			"Not all entries of this day are shown.",
		);
		expect(
			screen.getByRole("button", {
				name: "Thursday 24 December, not all entries shown",
			}),
		).toBeTruthy();
		// The days before the last one given are complete.
		expect(
			screen.queryByRole("button", { name: /^Not all entries of Monday 21/ }),
		).toBeNull();
	});

	it("counts a cut day as more than it was given", async () => {
		await mount({ entries: full(), rangeLimit: 4 });
		await shown();
		const more = screen.getByRole("button", {
			name: "At least 2 more on Thursday 24 December",
		});
		expect(more.textContent).toBe("+2…");
	});

	it("on a phone never calls a cut day empty", async () => {
		mockViewport(false);
		await mount({ rangeLimit: 2 });
		await press("Thursday 24 December, not all entries shown");
		expect(
			screen.getByText("Not all entries of this day are shown."),
		).toBeTruthy();
		expect(screen.queryByText("Nothing this day.")).toBeNull();
		await press("Week");
		await waitFor(() => expect(title()).toBe("21 – 27 Dec 2026"));
		await screen.findByRole("button", { name: "Open Gutters" });
		// Monday and Wednesday have nothing; from Thursday, the last day given, on nothing is certain.
		await waitFor(() =>
			expect(screen.getAllByText("Nothing this day.")).toHaveLength(2),
		);
	});

	const focused = (element: () => HTMLElement) =>
		waitFor(() => expect(document.activeElement).toBe(element()));
	const day = (name: RegExp) => () => screen.getByRole("button", { name });

	it("gives the keyboard back to the entry after Move to, for Undo at once", async () => {
		await mount();
		await shown();
		await moveTo("Tap", "31 December 2026");
		await focused(() => chip("Tap"));
		await userEvent.keyboard("{Control>}z{/Control}");
		await waitFor(() =>
			expect(due("Tap")).toEqual({ time: false, start: "2026-12-24" }),
		);
	});

	it("gives the keyboard to the day when the entry is not on the screen", async () => {
		await mount({ entries: full() });
		await shown();
		await press("3 more on Thursday 24 December");
		await press("Move E to…");
		await userEvent.click(
			screen.getByRole("button", { name: "24 December 2026" }),
		);
		await focused(day(/^Thursday 24 December/));
	});

	it("gives the keyboard back to the entry after the panel is closed", async () => {
		await mount();
		await shown();
		await userEvent.click(chip("Tap"));
		const panel = await screen.findByRole("dialog", { name: "Entry in Jobs" });
		await userEvent.click(within(panel).getByRole("button", { name: "Close" }));
		await focused(() => chip("Tap"));
	});

	it("gives the keyboard back after Escape in a menu, also of a deleted entry", async () => {
		const entries = house();
		await mount({ entries });
		await shown();
		fireEvent.contextMenu(chip("Tap"));
		await screen.findByRole("button", { name: "Move to…" });
		await userEvent.keyboard("{Escape}");
		await focused(() => chip("Tap"));
		fireEvent.contextMenu(chip("Tap"));
		await screen.findByRole("button", { name: "Move to…" });
		act(() =>
			api.remote([
				{ op: "entry.delete", entry: (entries[1] as DbEntry).id, at: 1 },
			]),
		);
		await screen.findByText("This entry was deleted meanwhile.");
		await userEvent.keyboard("{Escape}");
		await focused(day(/^Thursday 24 December/));
	});

	it("says it has to have a column when New entry is pressed", async () => {
		await mount({ views: [{ ...calendar, dateBy: undefined }] });
		await press("New entry");
		await screen.findByText("Choose a date column first.");
		expect(changes()).toEqual([]);
	});

	it("says it too on a board and a to-do list that still ask for columns", async () => {
		const board = await mount({
			views: [
				{ id: CAL, name: "Board", kind: "board", groupBy: "gone00000001" },
			],
		});
		await press("New entry");
		await screen.findByText("Choose a column to group by first.");
		board.unmount();
		await mount({ views: [{ id: CAL, name: "To do", kind: "todo" }] });
		await press("New");
		await screen.findByText("Choose the columns of the list first.");
		expect(changes()).toEqual([]);
	});

	it("says how many entries a day has and what Enter does", async () => {
		await mount({ entries: full() });
		await shown();
		const number = screen.getByRole("button", {
			name: "Thursday 24 December, 5 entries",
		});
		expect(number.getAttribute("aria-description")).toBe("Enter adds an entry");
	});

	it("ends a drag when another window moves the entry within the week", async () => {
		const entries = house();
		await mount({ entries });
		await shown();
		pickUp("Tap");
		expect(document.querySelector(".db-cal-ghost")).toBeTruthy();
		act(() =>
			api.remote([
				{
					op: "entry.set",
					entry: (entries[1] as DbEntry).id,
					column: DUE,
					value: { time: false, start: "2026-12-22" },
				},
			]),
		);
		await screen.findByText("This was changed meanwhile.");
		await waitFor(() =>
			expect(document.querySelector(".db-cal-ghost")).toBeNull(),
		);
		dropOn("2026-12-17");
		await act(() => new Promise((r) => setTimeout(r, 0)));
		expect(changes()).toEqual([]);
	});

	it("reads again when another day has begun", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		vi.setSystemTime(new Date("2026-12-24T22:59:50Z"));
		await mount();
		await shown();
		const reads = api.called("range").length;
		await act(() => vi.advanceTimersByTimeAsync(30_000));
		await waitFor(() =>
			expect(api.called("range").length).toBeGreaterThan(reads),
		);
		expect(
			cell("2026-12-25").querySelector('[aria-current="date"]'),
		).toBeTruthy();
	});

	it("says the last day of an entry over several days, and the month in a move", async () => {
		await mount();
		await shown();
		expect(chip("Holiday").getAttribute("aria-description")).toContain(
			"26 Dec to 5 Jan",
		);
		await moveTo("Tap", "31 December 2026");
		await screen.findByText("Tap: moved to 31 Dec.");
	});

	it("goes with the arrows of a phone over the edge of the month", async () => {
		mockViewport(false);
		await mount();
		await press(/^Thursday 31 December/);
		await userEvent.keyboard("{ArrowRight}");
		await waitFor(() => expect(title()).toBe("Jan 2027"));
		await focused(day(/^Friday 1 January/));
		expect(day(/^Friday 1 January/)().getAttribute("aria-pressed")).toBe(
			"true",
		);
	});

	it("starts the small month of Move to on the day the calendar does", async () => {
		vi.spyOn(navigator, "language", "get").mockReturnValue("en-US");
		await mount();
		await shown();
		fireEvent.contextMenu(chip("Tap"));
		await press("Move to…");
		const month = screen.getByRole("grid", { name: "December 2026" });
		expect(
			within(month)
				.getAllByRole("columnheader")
				.map((c) => c.textContent),
		).toEqual(["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"]);
		screen.getByRole("button", { name: "24 December 2026" }).focus();
		await userEvent.keyboard("{Home}");
		await focused(day(/^20 December 2026$/));
	});
});

describe("next and previous in the panel", () => {
	it("go by date, whatever order the rows have", () => {
		const entries = [
			entry("Later", "2026-12-20"),
			entry("None"),
			entry("Sooner", "2026-12-02"),
		];
		const order = stepOrder({
			store: {} as DbStore,
			db: { rows: entries, timeZone: ZONE } as unknown as DbSnapshot,
			schema: { titleName: "Name", columns, views: [calendar], roles: {} },
			view: calendar,
			sorts: undefined,
			context: {} as CellContext,
			entry: (entries[0] as DbEntry).id,
		});
		expect(order.list.map((e) => e.title)).toEqual(["Sooner", "Later", "None"]);
	});
});
