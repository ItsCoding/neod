import {
	type DbCommand,
	type DbEntry,
	type DbSchema,
	type DbView,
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
import { DatabasePage } from "../DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "../fake-db-api";

const STATUS = "status000001";
const AREA = "area00000001";
const COST = "cost00000001";
const IDEA = "idea00000001";
const DONE = "done00000001";
const ROOF = "roof00000001";
const HALL = "hall00000001";
const BOARD = "board0000001";
const TABLE = "table0000001";

const columns: DbSchema["columns"] = [
	{
		id: STATUS,
		name: "Status",
		type: "choice",
		options: [
			{ id: IDEA, name: "Idea", colour: "gray" },
			{ id: DONE, name: "Done", colour: "green" },
		],
	},
	{
		id: AREA,
		name: "Area",
		type: "choices",
		options: [
			{ id: ROOF, name: "Roof", colour: "orange" },
			{ id: HALL, name: "Hall", colour: "blue" },
		],
	},
	{ id: COST, name: "Cost", type: "number" },
];
const board: DbView = {
	id: BOARD,
	name: "Board",
	kind: "board",
	groupBy: STATUS,
};
const table: DbView = { id: TABLE, name: "Table", kind: "table" };

const cards = (): DbEntry[] => {
	let sort: string | null = null;
	const card = (title: string, values: DbEntry["values"]) => {
		sort = orderBetween(sort, null);
		return fakeEntry(title, values, sort);
	};
	return [
		card("Tiles", { [STATUS]: IDEA, [AREA]: [ROOF], [COST]: 420 }),
		card("Paint", { [STATUS]: IDEA }),
		card("Boiler", { [STATUS]: DONE }),
	];
};

let api: FakeNotesDbApi;
let entries: DbEntry[];

async function mount(
	options: {
		readOnly?: boolean;
		views?: DbView[];
		columns?: DbSchema["columns"];
		entries?: DbEntry[];
	} = {},
) {
	entries = options.entries ?? cards();
	api = new FakeNotesDbApi(
		{
			titleName: "Name",
			columns: options.columns ?? columns,
			views: options.views ?? [board, table],
			roles: {},
		},
		entries,
	);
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
	await screen.findByRole("tablist", { name: "Views" });
	await screen.findByRole("tab", { name: (options.views ?? [board])[0]?.name });
	return view;
}

const lane = (name: string) => screen.getByRole("region", { name });
const inLane = (name: string) =>
	within(lane(name))
		.queryAllByRole("button", { name: /^Open / })
		.map((b) => b.getAttribute("aria-label")?.slice(5));
const shows = (name: string, ...titles: string[]) =>
	waitFor(() => expect(inLane(name)).toEqual(titles));
const press = async (name: string | RegExp) =>
	userEvent.click(await screen.findByRole("button", { name }));
const card = (title: string, at = 0) =>
	screen.getAllByRole("button", { name: `Open ${title}` })[at] as HTMLElement;
const changes = () =>
	api
		.called<{ commands: DbCommand[] }>("change")
		.map((c) => c.commands.map((x) => x.op));
const value = (title: string, column: string) =>
	api.entryList().find((e) => e.title === title)?.values[column];
const moveTo = async (title: string, group: string, at = 0) => {
	await userEvent.click(
		screen.getAllByRole("button", { name: `Move ${title} to…` })[
			at
		] as HTMLElement,
	);
	await userEvent.click(
		within(screen.getByRole("dialog", { name: `Move ${title}` })).getByRole(
			"option",
			{ name: group },
		),
	);
};

/** jsdom lays nothing out: the lane "under the pointer" is named, and a positive `y` is below every card. */
let under: Element | null = null;
beforeEach(() => {
	mockViewport(true);
	under = null;
	document.elementFromPoint = () => under;
});
afterEach(() => vi.useRealTimers());

const pointer = (
	type: "pointerDown" | "pointerMove" | "pointerUp",
	target: Element | Window,
	y: number,
	pointerType = "mouse",
	x = 0,
) =>
	fireEvent[type](target, {
		button: 0,
		pointerId: 1,
		pointerType,
		clientX: x,
		clientY: y,
	});
const pickUp = (title: string) => {
	pointer("pointerDown", card(title), 100);
	pointer("pointerMove", window, 130);
};
const dropOn = (name: string, y = 500) => {
	under = lane(name);
	pointer("pointerMove", window, y);
	pointer("pointerUp", window, y);
};

describe("a board", () => {
	it("shows the groups with their counts and cards, and opens one", async () => {
		const view = await mount();
		await shows("Idea", "Tiles", "Paint");
		await shows("Done", "Boiler");
		expect(screen.queryByRole("region", { name: "No Status" })).toBeNull();
		expect(within(lane("Idea")).getByText("2")).toBeTruthy();
		const tiles = card("Tiles").closest("li") as HTMLElement;
		expect(tiles.textContent).toContain("Roof");
		expect(tiles.textContent).toContain("Cost: 420");
		// The column it is grouped by is the lane: not said again.
		expect(tiles.textContent).not.toContain("Idea");
		expect((await axe(view.container)).violations).toEqual([]);
		await userEvent.click(card("Tiles"));
		expect(
			(await screen.findByRole("dialog", { name: "Entry in Jobs" }))
				.textContent,
		).toContain("Tiles");
	});

	it("makes a card in a group with its value and what the filter asks for", async () => {
		await mount({
			views: [
				{
					...board,
					filter: {
						match: "all",
						conditions: [{ column: AREA, op: "contains", value: HALL }],
					},
				},
			],
			entries: [],
		});
		await userEvent.click(
			await within(
				await screen.findByRole("region", { name: "Done" }),
			).findByRole("button", { name: "New in Done" }),
		);
		const field = await screen.findByRole("textbox", {
			name: "Name of New entry",
		});
		await userEvent.clear(field);
		await userEvent.type(field, "Gutter{Enter}");
		await shows("Done", "Gutter");
		await waitFor(() => expect(value("Gutter", STATUS)).toBe(DONE));
		expect(value("Gutter", AREA)).toEqual([HALL]);
	});

	it("moves a card from its menu", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		await moveTo("Paint", "Done");
		await shows("Done", "Paint", "Boiler");
		expect(value("Paint", STATUS)).toBe(DONE);
		await moveTo("Paint", "No Status");
		await shows("No Status", "Paint");
		expect(value("Paint", STATUS)).toBeUndefined();
	});

	it("replaces only the choice a card was taken from", async () => {
		const list = cards();
		(list[0] as DbEntry).values[AREA] = [ROOF, HALL];
		await mount({ views: [{ ...board, groupBy: AREA }], entries: list });
		await shows("Roof", "Tiles");
		await shows("Hall", "Tiles");
		await moveTo("Tiles", "No Area", 1);
		await waitFor(() => expect(value("Tiles", AREA)).toEqual([ROOF]));
		await shows("Hall");
	});

	it("moves by the keyboard, into another group and inside one", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		card("Paint").focus();
		await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
		await shows("Idea", "Paint", "Tiles");
		await waitFor(() => expect(document.activeElement).toBe(card("Paint")));
		await userEvent.keyboard("{Alt>}{ArrowRight}{/Alt}");
		await shows("Done", "Paint", "Boiler");
		await waitFor(() => expect(document.activeElement).toBe(card("Paint")));
		await userEvent.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(card("Boiler"));
		await userEvent.keyboard("{ArrowLeft}");
		expect(document.activeElement).toBe(card("Tiles"));
	});

	it("drags into another group: value and place in one change, undone in one step", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		pickUp("Tiles");
		dropOn("Done", 500);
		await shows("Done", "Boiler", "Tiles");
		await waitFor(() =>
			expect(changes()).toEqual([["entry.set", "entry.move"]]),
		);
		await press("Undo");
		await shows("Idea", "Tiles", "Paint");
		await shows("Done", "Boiler");
	});

	it("offers No <column> while a card is dragged, also when empty, and clears the value there", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		const names = () =>
			screen
				.getAllByRole("region")
				.map((r) => r.getAttribute("aria-label"))
				.filter((n) => n === "Idea" || n === "Done" || n === "No Status");
		expect(names()).toEqual(["Idea", "Done"]);
		pickUp("Tiles");
		// After the others, so that none of them moves under the pointer.
		await waitFor(() => expect(names()).toEqual(["Idea", "Done", "No Status"]));
		dropOn("No Status");
		await shows("No Status", "Tiles");
		expect(value("Tiles", STATUS)).toBeUndefined();
		// It has an entry now and stands first.
		expect(names()).toEqual(["No Status", "Idea", "Done"]);
	});

	it("takes the empty No <column> away again when the drag is given up", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		pickUp("Tiles");
		await screen.findByRole("region", { name: "No Status" });
		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() =>
			expect(screen.queryByRole("region", { name: "No Status" })).toBeNull(),
		);
	});

	it("never offers it where nothing may be changed", async () => {
		await mount({ readOnly: true });
		await shows("Idea", "Tiles", "Paint");
		pickUp("Tiles");
		expect(screen.queryByRole("region", { name: "No Status" })).toBeNull();
	});

	it("drags inside a group to change the order", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		pickUp("Paint");
		dropOn("Idea", -5);
		await shows("Idea", "Paint", "Tiles");
		expect(changes()).toEqual([["entry.move"]]);
	});

	it("says why a sorted view keeps its order, and still moves between groups", async () => {
		await mount({
			views: [{ ...board, sorts: [{ column: "title", dir: "asc" }] }],
		});
		await shows("Idea", "Paint", "Tiles");
		pickUp("Tiles");
		dropOn("Idea", -5);
		expect(
			await screen.findByText(
				"Sorted by Name, so entries cannot be moved by hand.",
			),
		).toBeTruthy();
		expect(changes()).toEqual([]);
		pickUp("Tiles");
		dropOn("Done", 500);
		await shows("Done", "Boiler", "Tiles");
		expect(changes()).toEqual([["entry.set"]]);
	});

	it("takes a finger only after it has rested: a swipe scrolls", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		vi.useFakeTimers({ shouldAdvanceTime: true });
		pointer("pointerDown", card("Tiles"), 100, "touch");
		pointer("pointerMove", window, 160, "touch");
		await act(() => vi.advanceTimersByTimeAsync(600));
		under = lane("Done");
		pointer("pointerMove", window, 500, "touch");
		pointer("pointerUp", window, 500, "touch");
		expect(changes()).toEqual([]);
		pointer("pointerDown", card("Tiles"), 100, "touch");
		await act(() => vi.advanceTimersByTimeAsync(600));
		dropOn("Done", 500);
		await shows("Done", "Boiler", "Tiles");
	});

	it("gives up a drag with Escape", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		pickUp("Tiles");
		under = lane("Done");
		pointer("pointerMove", window, 500);
		await userEvent.keyboard("{Escape}");
		pointer("pointerUp", window, 500);
		expect(changes()).toEqual([]);
	});

	it.each([
		[
			"deleted",
			(id: string): DbCommand => ({ op: "entry.delete", entry: id, at: 5 }),
			"“Tiles” was deleted meanwhile.",
		],
		[
			"moved",
			(id: string): DbCommand => ({
				op: "entry.set",
				entry: id,
				column: STATUS,
				value: DONE,
			}),
			"“Tiles” was moved meanwhile.",
		],
		[
			"left without its column",
			(): DbCommand => ({ op: "column.delete", column: STATUS }),
			"The column of this board was deleted meanwhile.",
		],
	])(
		"ends a drag of a card that was %s elsewhere",
		async (_, command, said) => {
			await mount();
			await shows("Idea", "Tiles", "Paint");
			pickUp("Tiles");
			act(() => api.remote([command(entries[0]?.id as string)]));
			expect(await screen.findByText(said)).toBeTruthy();
			pointer("pointerUp", window, 500);
			expect(changes()).toEqual([]);
		},
	);

	it("follows another window that changes a card while it is dragged", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		pickUp("Tiles");
		act(() =>
			api.remote([
				{
					op: "entry.set",
					entry: entries[0]?.id as string,
					column: "title",
					value: "Roof tiles",
				},
			]),
		);
		await shows("Idea", "Roof tiles", "Paint");
		dropOn("Done");
		await shows("Done", "Boiler", "Roof tiles");
	});

	it("puts a refused card back and says why", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		api.failNext.set("change", new Error("This database is full."));
		await moveTo("Paint", "Done");
		expect(await screen.findByText("This database is full.")).toBeTruthy();
		await shows("Idea", "Tiles", "Paint");
	});

	it("reads 50 cards of a group and more when asked", async () => {
		let sort: string | null = null;
		const many = Array.from({ length: 60 }, (_, i) => {
			sort = orderBetween(sort, null);
			return fakeEntry(`E${i + 1}`, { [STATUS]: IDEA }, sort);
		});
		await mount({ entries: many });
		await waitFor(() => expect(inLane("Idea")).toHaveLength(50));
		expect(lane("Idea").textContent).toContain("Showing 50 of 60");
		await press("Load more in Idea");
		await waitFor(() => expect(inLane("Idea")).toHaveLength(60));
		expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();
	});

	it("changes nothing when it may only be read", async () => {
		await mount({ readOnly: true });
		await shows("Idea", "Tiles", "Paint");
		expect(screen.queryByRole("button", { name: /^Move / })).toBeNull();
		expect(screen.queryByRole("button", { name: /^New in/ })).toBeNull();
		pickUp("Tiles");
		dropOn("Done");
		card("Tiles").focus();
		await userEvent.keyboard("{Alt>}{ArrowRight}{/Alt}");
		expect(changes()).toEqual([]);
	});

	it("can be read offline, not moved", async () => {
		await mount();
		await shows("Idea", "Tiles", "Paint");
		act(() => api.online(false));
		await screen.findByText("Offline");
		expect(screen.queryByRole("button", { name: /^Move / })).toBeNull();
		expect(screen.queryByRole("button", { name: /^New in/ })).toBeNull();
		await shows("Idea", "Tiles", "Paint");
	});

	it("says when there is nothing, or nothing that matches", async () => {
		const view = await mount({ entries: [] });
		expect(await screen.findByText("No entries yet")).toBeTruthy();
		expect(
			screen.getByText(
				"An entry is one card here, with a page of its own behind it.",
			),
		).toBeTruthy();
		expect(lane("Idea")).toBeTruthy();
		view.unmount();
		await mount({
			views: [
				{
					...board,
					filter: {
						match: "all",
						conditions: [{ column: COST, op: "gt", value: 9000 }],
					},
				},
			],
		});
		expect(await screen.findByText("Nothing matches")).toBeTruthy();
	});
});

describe("choosing what a board groups by", () => {
	it("says that the column is gone, and takes another", async () => {
		await mount({ views: [{ ...board, groupBy: "gone00000001" }] });
		expect(
			await screen.findByText("The column this board was grouped by is gone"),
		).toBeTruthy();
		await press("Group by Area");
		await shows("Roof", "Tiles");
		expect(screen.getByText("Grouped by Area")).toBeTruthy();
	});

	it("adds a board from the plus, asking for its column", async () => {
		await mount({ views: [table] });
		await press("Add a view");
		await userEvent.click(screen.getByRole("menuitem", { name: "Board" }));
		await press("Group by Status");
		await shows("Idea", "Tiles", "Paint");
		expect(api.schema.views[1]).toMatchObject({
			kind: "board",
			name: "Board",
			groupBy: STATUS,
		});
	});

	it("offers a Status column when there is nothing to group by", async () => {
		await mount({
			views: [table],
			columns: [{ id: COST, name: "Cost", type: "number" }],
			entries: [fakeEntry("Tiles", {}, "1")],
		});
		await press("Add a view");
		await userEvent.click(screen.getByRole("menuitem", { name: "Board" }));
		await press("Add a “Status” column");
		await shows("No Status", "Tiles");
		for (const name of ["To do", "Doing", "Done"])
			expect(lane(name)).toBeTruthy();
		expect(changes()).toEqual([["column.add", "view.add"]]);
	});

	it("turns a table into a board and back, keeping filter, sorts and widths", async () => {
		const kept = {
			filter: {
				match: "all" as const,
				conditions: [{ column: STATUS, op: "is", value: IDEA }],
			},
			sorts: [{ column: "title", dir: "desc" as const }],
			widths: { [COST]: 222 },
		};
		await mount({ views: [{ ...table, ...kept }] });
		await screen.findByRole("grid");
		await press("View options: Table");
		await press("Change to board…");
		await press("Group by Status");
		await shows("Idea", "Tiles", "Paint");
		expect(api.schema.views[0]).toMatchObject({
			...kept,
			kind: "board",
			groupBy: STATUS,
		});
		await press("View options: Table");
		await press("Change to table");
		await screen.findByRole("grid");
		expect(api.schema.views[0]).toEqual({ ...table, ...kept });
	});

	it("offers all three kinds from the plus and the view menu, keeping filter, sorts and widths", async () => {
		const kept = {
			filter: {
				match: "all" as const,
				conditions: [{ column: STATUS, op: "is", value: IDEA }],
			},
			sorts: [{ column: "title", dir: "desc" as const }],
			widths: { [COST]: 222 },
		};
		await mount({ views: [{ ...table, ...kept }] });
		await screen.findByRole("grid");
		await press("View options: Table");
		expect(
			screen.getByRole("button", { name: "Change to board…" }),
		).toBeTruthy();
		await press("Change to to-do list");
		// No date and nothing that means done: it asks, as the board asks for its column.
		expect(
			await screen.findByRole("heading", { name: "Show as a to-do list" }),
		).toBeTruthy();
		expect(api.schema.views[0]).toEqual({ ...table, ...kept, kind: "todo" });
		await press("Show the list");
		await press("View options: Table");
		expect(screen.queryByRole("button", { name: /to-do list/ })).toBeNull();
		expect(
			screen.getByRole("button", { name: "Change to table" }),
		).toBeTruthy();
		await press("Change to board…");
		await press("Group by Status");
		await shows("Idea", "Tiles", "Paint");
		await press("View options: Table");
		await press("Change to to-do list");
		await screen.findByRole("textbox", { name: "Add a to-do" });
		expect(api.schema.views[0]).toEqual({ ...table, ...kept, kind: "todo" });
		await press("View options: Table");
		await press("Change to table");
		await screen.findByRole("grid");
		expect(api.schema.views[0]).toEqual({ ...table, ...kept });
	});

	it("adds a to-do list from the plus", async () => {
		await mount();
		await press("Add a view");
		await userEvent.click(screen.getByRole("menuitem", { name: "To-do list" }));
		expect(
			await screen.findByRole("heading", { name: "Show as a to-do list" }),
		).toBeTruthy();
		expect(await screen.findByRole("tab", { name: "To do" })).toBeTruthy();
		expect(api.schema.views.at(-1)).toMatchObject({ kind: "todo" });
	});

	it("hides empty groups and folds one", async () => {
		await mount({ entries: cards().slice(0, 2) });
		await shows("Done");
		await press("View options: Board");
		await press("Hide empty groups");
		await waitFor(() =>
			expect(screen.queryByRole("region", { name: "Done" })).toBeNull(),
		);
		await press("Group menu of Idea");
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Fold this group" }),
		);
		await shows("Idea");
		await press("Unfold Idea, 2 entries");
		await shows("Idea", "Tiles", "Paint");
	});

	it("deletes a choice from the group's menu, as in the table", async () => {
		await mount();
		await shows("Done", "Boiler");
		await press("Group menu of Done");
		await userEvent.click(
			screen.getByRole("menuitem", {
				name: "Rename, colour, order or delete…",
			}),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Choices of Status",
		});
		await userEvent.click(
			within(dialog).getByRole("button", { name: /^Delete/ }),
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: /^Delete/ }),
		);
		await shows("No Status", "Boiler");
		expect(screen.queryByRole("region", { name: "Done" })).toBeNull();
	});
});

describe("ticking on a board", () => {
	it("says when that was the last one", async () => {
		await mount();
		api.repeats = [{ entryId: "x", next: null, why: "until" }];
		await moveTo("Paint", "Done");
		await screen.findByText("That was the last one.");
	});
});
