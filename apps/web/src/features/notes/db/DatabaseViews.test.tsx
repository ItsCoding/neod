import type { DbSchema, DbView, NotesDbEntriesInput } from "@neo/shared";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { deviceTimeZone } from "@/lib/format";
import { mockViewport } from "@/test/media";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";

const COST = "costaaaaaaaa";
const DONE = "doneaaaaaaaa";
const AREA = "areaaaaaaaaa";
const ROOF = "roofaaaaaaaa";
const HALL = "hallaaaaaaaa";
const TABLE = "viewaaaaaaaa";

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: COST, name: "Cost", type: "number" },
		{ id: DONE, name: "Done", type: "checkbox" },
		{
			id: AREA,
			name: "Area",
			type: "choices",
			options: [
				{ id: ROOF, name: "Roof", colour: "gray" },
				{ id: HALL, name: "Hall", colour: "blue" },
			],
		},
	],
	views: [{ id: TABLE, name: "Table", kind: "table" }],
	roles: {},
};

let api: FakeNotesDbApi;

async function mount(
	options: { readOnly?: boolean; view?: Partial<DbView>; more?: DbView[] } = {},
) {
	const views = [
		{ ...(schema.views[0] as DbView), ...options.view },
		...(options.more ?? []),
	];
	api = new FakeNotesDbApi({ ...schema, views }, [
		fakeEntry("Tiles", { [COST]: 420, [AREA]: [ROOF] }, "1"),
		fakeEntry("Apple tree", { [COST]: 10 }, "2"),
		fakeEntry("Boiler", { [COST]: 90, [DONE]: true }, "3"),
	]);
	const notes = new FakeNotesApi();
	notes.db = api;
	const view = render(
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage
					id={DB_ID}
					pages={[]}
					readOnly={options.readOnly ?? false}
				/>
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await screen.findByRole("grid");
	return view;
}

const titles = () =>
	within(screen.getByRole("grid"))
		.queryAllByRole("row")
		.map((row) => row.querySelector("td.db-title")?.textContent)
		.filter(Boolean);
const shows = (...names: string[]) =>
	waitFor(() => expect(titles()).toEqual(names));
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp) => userEvent.click(button(name));
const choose = (label: string, value: string) =>
	userEvent.selectOptions(screen.getByRole("combobox", { name: label }), value);
const inSort = (name: string | RegExp) =>
	userEvent.click(
		within(screen.getByRole("dialog", { name: "Sort" })).getByRole("button", {
			name,
		}),
	);
/** The list is read again after a change, and then the entry it left out on its own. */
const readAgain = async () => {
	await waitFor(() => expect(api.called("entry").length).toBeGreaterThan(0));
	await act(async () => {});
};
const view = (at = 0) => api.schema.views[at] as DbView;
const asked = () => api.called<NotesDbEntriesInput>("entries").at(-1);
/** The cell of the entry with this title, in the column at this place. */
const cell = (title: string, column: number) => {
	const row = within(screen.getByRole("grid"))
		.getByText(title)
		.closest("tr") as HTMLElement;
	return within(row).getAllByRole("gridcell")[column] as HTMLElement;
};
const costOver = async (amount: string) => {
	await press("Filter");
	await press("Add a condition");
	await choose("Column", COST);
	await choose("Comparison", "gt");
	await userEvent.type(
		screen.getByRole("spinbutton", { name: "Value" }),
		`${amount}{Enter}`,
	);
};

beforeEach(() => {
	mockViewport(true);
});

describe("filtering", () => {
	it("is saved with the view, asked of the server, and shown as a chip to remove", async () => {
		await mount();
		await costOver("50");
		await shows("Tiles", "Boiler");
		expect(view().filter).toEqual({
			match: "all",
			conditions: [{ column: COST, op: "gt", value: 50 }],
		});
		const result = await axe(document.body, {
			rules: {
				"color-contrast": { enabled: false },
				region: { enabled: false },
			},
		});
		expect(result.violations).toEqual([]);
		await userEvent.keyboard("{Escape}");
		expect(screen.getByText("Saved with this view")).toBeTruthy();
		await press("Remove the filter: Cost is more than 50");
		await shows("Tiles", "Apple tree", "Boiler");
		expect(view().filter).toBeUndefined();
	});

	it("is one's own when the database may only be read", async () => {
		await mount({ readOnly: true });
		await costOver("50");
		await shows("Tiles", "Boiler");
		expect(asked()?.filter?.conditions).toHaveLength(1);
		expect(api.commands()).toEqual([]);
		await userEvent.keyboard("{Escape}");
		expect(screen.getByText("Only for you, not saved")).toBeTruthy();
	});

	it("shows what another device saved while it is open, the later one winning", async () => {
		await mount();
		await press("Filter");
		api.remote([
			{
				op: "view.change",
				view: TABLE,
				patch: {
					filter: {
						match: "all",
						conditions: [{ column: DONE, op: "is", value: true }],
					},
				},
			},
		]);
		await shows("Boiler");
		expect(
			(screen.getByRole("combobox", { name: "Column" }) as HTMLSelectElement)
				.value,
		).toBe(DONE);
	});

	it("says so when nothing matches, and can be taken away", async () => {
		await mount();
		await costOver("5000");
		await userEvent.keyboard("{Escape}");
		await screen.findByText("Nothing matches");
		await press("Clear the filter");
		await shows("Tiles", "Apple tree", "Boiler");
	});

	it("tells the server the time zone of this device", async () => {
		await mount();
		expect(asked()?.timeZone).toBe(deviceTimeZone());
	});

	it("keeps an entry that no longer matches while it is being edited", async () => {
		await mount({
			view: {
				filter: {
					match: "all",
					conditions: [{ column: AREA, op: "contains", value: ROOF }],
				},
			},
		});
		await shows("Tiles");
		await userEvent.click(cell("Tiles", 3));
		await userEvent.click(screen.getByRole("option", { name: "Roof" }));
		await userEvent.click(screen.getByRole("option", { name: "Hall" }));
		await waitFor(() => expect(asked()).toBeTruthy());
		await readAgain();
		expect(titles()).toEqual(["Tiles"]);
		await userEvent.keyboard("{Escape}");
		await shows();
	});

	it("keeps the keyboard in the table when a ticked entry leaves it", async () => {
		await mount({
			view: {
				filter: {
					match: "all",
					conditions: [{ column: DONE, op: "is", value: false }],
				},
			},
		});
		await shows("Tiles", "Apple tree");
		cell("Tiles", 2).focus();
		await userEvent.keyboard(" ");
		await shows("Apple tree");
		await waitFor(() =>
			expect(document.activeElement).toBe(cell("Apple tree", 2)),
		);
	});

	it("shows a new entry, with the values the filter asks for", async () => {
		await mount({
			view: {
				filter: {
					match: "all",
					conditions: [{ column: DONE, op: "is", value: true }],
				},
			},
		});
		await press("New entry");
		await userEvent.keyboard("Paint{Enter}");
		await shows("Boiler", "Paint");
		expect(api.entryList().find((e) => e.title === "Paint")?.values[DONE]).toBe(
			true,
		);
	});

	it("keeps showing a new entry that cannot match, until the view is left", async () => {
		await mount({
			view: {
				filter: {
					match: "all",
					conditions: [{ column: COST, op: "gt", value: 100 }],
				},
			},
			more: [{ id: "allaaaaaaaaa", name: "All", kind: "table" }],
		});
		await press("New entry");
		await userEvent.keyboard("Paint{Enter}");
		await waitFor(() =>
			expect(api.entryList().map((e) => e.title)).toContain("Paint"),
		);
		await readAgain();
		expect(titles()).toEqual(["Tiles", "Paint"]);
		await userEvent.click(screen.getByRole("tab", { name: "All" }));
		await shows("Tiles", "Apple tree", "Boiler", "Paint");
		await userEvent.click(screen.getByRole("tab", { name: "Table" }));
		await shows("Tiles");
	});
});

describe("sorting and searching", () => {
	it("sorts by a column, the other way round, and back to the own order", async () => {
		await mount();
		await press("Sort");
		await inSort("Cost");
		await shows("Apple tree", "Boiler", "Tiles");
		expect(view().sorts).toEqual([{ column: COST, dir: "asc" }]);
		await inSort(/^Cost, first to last/);
		await shows("Tiles", "Boiler", "Apple tree");
		await inSort("No sorting (own order)");
		await shows("Tiles", "Apple tree", "Boiler");
		expect(view().sorts).toBeUndefined();
	});

	it("searches all entries on the server and saves nothing", async () => {
		await mount();
		await press("Search in this database");
		await userEvent.type(
			screen.getByRole("searchbox", { name: "Search in this database" }),
			"boil",
		);
		await shows("Boiler");
		expect(asked()?.search).toBe("boil");
		expect(api.commands()).toEqual([]);
		await press("Close the search");
		await waitFor(() =>
			expect(document.activeElement).toBe(button("Search in this database")),
		);
		await shows("Tiles", "Apple tree", "Boiler");
	});

	it("is opened from the header menu too", async () => {
		await mount();
		await userEvent.click(
			within(screen.getByRole("grid")).getByRole("button", { name: "Cost" }),
		);
		await press("Sort first to last");
		await shows("Apple tree", "Boiler", "Tiles");
	});
});

describe("sums below the columns", () => {
	const foot = () =>
		screen.getByRole("grid").querySelector("tfoot")?.textContent;

	it("are chosen, worked out over all matching entries, and taken away", async () => {
		await mount();
		expect(foot()).toContain("Count 3");
		await userEvent.click(
			within(screen.getByRole("grid")).getByRole("button", { name: "Cost" }),
		);
		await press("Below the column");
		await press("Sum (numbers only)");
		await waitFor(() => expect(foot()).toContain("Sum 520"));
		expect(view().sums).toEqual({ [COST]: "sum" });
		await press(/^Below Cost/);
		await press("Nothing");
		await waitFor(() => expect(foot()).not.toContain("Sum"));
		await press(/^Below Name/);
		await press("Nothing");
		await waitFor(() => expect(foot()).not.toContain("Count"));
	});
});

describe("saved views", () => {
	const tabs = () => screen.getAllByRole("tab").map((t) => t.textContent);
	const options = (name: string) => press(`View options: ${name}`);

	it("are added and named", async () => {
		await mount();
		await press("Add a view");
		await userEvent.click(screen.getByRole("menuitem", { name: "Table" }));
		const input = await screen.findByRole("textbox", {
			name: "Name of the view",
		});
		await userEvent.clear(input);
		await userEvent.type(input, "Cheap{Enter}");
		await waitFor(() => expect(tabs()).toEqual(["Table", "Cheap"]));
		expect(
			screen.getByRole("tab", { name: "Cheap" }).getAttribute("aria-selected"),
		).toBe("true");
	});

	it("are copied, moved and deleted, and a deletion can be undone", async () => {
		await mount({ view: { sorts: [{ column: COST, dir: "asc" }] } });
		await options("Table");
		expect(button("Delete view").getAttribute("aria-disabled")).toBe("true");
		await press("Copy");
		await waitFor(() => expect(tabs()).toEqual(["Table", "Table copy"]));
		expect(view(1).sorts).toEqual(view(0).sorts);
		await options("Table copy");
		await press("Move left");
		await waitFor(() => expect(tabs()).toEqual(["Table copy", "Table"]));
		await press("Delete view");
		const dialog = screen.getByRole("dialog", {
			name: "Delete the view “Table copy”?",
		});
		expect(dialog.textContent).toContain("entries stay");
		await press("Delete view");
		await waitFor(() => expect(tabs()).toEqual(["Table"]));
		await press("Undo");
		await waitFor(() => expect(tabs()).toEqual(["Table copy", "Table"]));
	});

	it("keep a typed name when another device deletes the view", async () => {
		await mount({
			more: [{ id: "allaaaaaaaaa", name: "All", kind: "table" }],
		});
		await userEvent.click(screen.getByRole("tab", { name: "All" }));
		await options("All");
		await press("Rename");
		await userEvent.type(screen.getByRole("textbox"), " of it");
		api.remote([{ op: "view.delete", view: "allaaaaaaaaa" }]);
		await screen.findByText("This view was deleted meanwhile.");
		expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe(
			"All of it",
		);
		await shows("Tiles", "Apple tree", "Boiler");
	});

	it("of a later neod stay, shown as a table", async () => {
		await mount({
			more: [{ id: "lateraaaaaaa", name: "Gantt", kind: "gantt" }],
		});
		await userEvent.click(screen.getByRole("tab", { name: "Gantt" }));
		expect(
			await screen.findByText("This view is shown here as a table."),
		).toBeTruthy();
		await shows("Tiles", "Apple tree", "Boiler");
		expect(view(1).kind).toBe("gantt");
		expect(api.commands()).toEqual([]);
	});

	it("can only be switched when the database may only be read", async () => {
		await mount({ readOnly: true });
		expect(screen.queryByRole("button", { name: "Add a view" })).toBeNull();
		expect(screen.queryByRole("button", { name: /View options/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Move / })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Below / })).toBeNull();
	});
});

describe("the own order", () => {
	it("keeps Alt and the arrows from the desktop, which would open its overview", async () => {
		await mount();
		expect(screen.getByRole("grid").hasAttribute("data-wm-alt-keys")).toBe(
			true,
		);
	});

	it("is changed with Alt and the arrows", async () => {
		await mount();
		cell("Tiles", 1).focus();
		await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
		await shows("Apple tree", "Tiles", "Boiler");
		await waitFor(() => expect(document.activeElement).toBe(cell("Tiles", 1)));
		expect(screen.getByText("Tiles is now 2 of 3.")).toBeTruthy();
		await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
		await shows("Tiles", "Apple tree", "Boiler");
	});

	it("is changed by the menu of the row", async () => {
		await mount();
		await press("Move Boiler");
		await press("Move to the top");
		await shows("Boiler", "Tiles", "Apple tree");
	});

	it("cannot be changed while sorted, and says why", async () => {
		await mount({ view: { sorts: [{ column: COST, dir: "asc" }] } });
		cell("Tiles", 1).focus();
		await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
		expect(
			await screen.findByText(
				"Sorted by Cost, so entries cannot be moved by hand.",
			),
		).toBeTruthy();
		expect(api.commands()).toEqual([]);
		await press("Move Tiles");
		expect(screen.queryByRole("button", { name: "Move up" })).toBeNull();
	});
});
