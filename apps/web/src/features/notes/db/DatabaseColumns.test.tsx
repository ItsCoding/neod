import type { DbEntry, DbSchema } from "@neo/shared";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";

const COST = "costaaaaaaaa";
const LINK = "linkaaaaaaaa";
const STATUS = "statusaaaaaa";
const LATER = "lateraaaaaaa";
const IDEA = "ideaaaaaaaaa";
const DONE = "doneaaaaaaaa";

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: COST, name: "Cost", type: "number" },
		{ id: LINK, name: "Link", type: "link" },
		{
			id: STATUS,
			name: "Status",
			type: "choice",
			options: [
				{ id: IDEA, name: "Idea", colour: "gray" },
				{ id: DONE, name: "Done", colour: "green" },
			],
		},
		{ id: LATER, name: "Related", type: "relation" },
	],
	views: [{ id: "viewaaaaaaaa", name: "Table", kind: "table" }],
	roles: {},
};

let api: FakeNotesDbApi;
let entry: DbEntry;

async function mount(options: { readOnly?: boolean } = {}) {
	entry = fakeEntry(
		"Order tiles",
		{ [COST]: 420, [LINK]: "example.com/tiles", [STATUS]: IDEA },
		"1",
	);
	api = new FakeNotesDbApi(schema, [entry]);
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

const headers = () =>
	screen
		.getAllByRole("columnheader")
		.map((h) => h.textContent)
		.filter(Boolean);
const head = (name: string) =>
	within(screen.getByRole("grid")).getByRole("button", { name });
const column = (id: string) => api.schema.columns.find((c) => c.id === id);
const item = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp) => userEvent.click(item(name));
/** A choice in the list of choices, which may have the name of an action. */
const pick = (name: string) =>
	userEvent.click(screen.getByRole("button", { name, pressed: false }));
const open = async (name: string) => {
	await userEvent.click(head(name));
	await screen.findByRole("dialog", { name: `Column ${name}` });
};
const undo = () =>
	userEvent.click(screen.getByRole("button", { name: "Undo" }));

beforeEach(() => {
	mockViewport(true);
});

const editingButtons = (grid: HTMLElement) =>
	within(grid)
		.queryAllByRole("button")
		.filter((b) => !b.getAttribute("aria-label")?.startsWith("Open "));

describe("the menu of a column", () => {
	it("opens from the header, without accessibility faults, and gives the focus back", async () => {
		await mount();
		await open("Cost");
		const result = await axe(document.body, {
			rules: {
				"color-contrast": { enabled: false },
				region: { enabled: false },
			},
		});
		expect(result.violations).toEqual([]);
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();
		await waitFor(() => expect(document.activeElement).toBe(head("Cost")));
	});

	it("is reached from the cells with the arrows", async () => {
		await mount();
		const first = screen.getAllByRole("gridcell")[1] as HTMLElement;
		first.focus();
		await userEvent.keyboard("{ArrowUp}");
		expect(document.activeElement).toBe(head("Cost"));
		await userEvent.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(head("Link"));
		await userEvent.keyboard("{ArrowDown}");
		expect(document.activeElement?.textContent).toContain("example.com");
		await userEvent.keyboard("{ArrowUp}{Enter}");
		expect(screen.getByRole("dialog", { name: "Column Link" })).toBeTruthy();
	});

	it("renames, also the column of the titles", async () => {
		await mount();
		await open("Cost");
		await press("Rename");
		const input = screen.getByRole("textbox", { name: "Name of the column" });
		await userEvent.clear(input);
		await userEvent.type(input, "Price{Enter}");
		await waitFor(() => expect(column(COST)?.name).toBe("Price"));
		await open("Name");
		expect(screen.queryByRole("button", { name: "Delete column" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Change type" })).toBeNull();
		await press("Rename");
		await userEvent.clear(screen.getByRole("textbox"));
		await userEvent.type(screen.getByRole("textbox"), "Job{Enter}");
		await waitFor(() => expect(api.schema.titleName).toBe("Job"));
	});

	it("moves and resizes without a mouse, and stays open for it", async () => {
		await mount();
		await open("Cost");
		await press("Move right");
		await waitFor(() =>
			expect(headers()).toEqual(["Name", "Link", "Cost", "Status", "Related"]),
		);
		expect(screen.getByText("Cost is now column 3 of 5.")).toBeTruthy();
		await press("Wider");
		await waitFor(() => expect(api.schema.views[0]?.widths?.[COST]).toBe(110));
		expect(screen.getByRole("dialog", { name: "Column Cost" })).toBeTruthy();
	});

	it("hides a column, which the list of columns shows again", async () => {
		await mount();
		await open("Cost");
		await press("Hide in this view");
		await waitFor(() => expect(headers()).not.toContain("Cost"));
		await press("Columns in this view");
		await userEvent.click(
			screen.getByRole("menuitemcheckbox", { name: "Cost" }),
		);
		await waitFor(() => expect(headers()).toContain("Cost"));
	});

	it("says what deleting does, and undo brings the column and its values back", async () => {
		await mount();
		await open("Cost");
		await press("Delete column");
		const dialog = screen.getByRole("dialog", {
			name: "Delete the column “Cost”?",
		});
		expect(dialog.textContent).toContain("Undo brings");
		expect(dialog.textContent).toContain("history");
		expect(api.commands()).toEqual([]);
		await press("Delete column");
		await waitFor(() => expect(headers()).not.toContain("Cost"));
		await screen.findByText("Deleted the column “Cost”");
		await undo();
		await waitFor(() => expect(headers()).toContain("Cost"));
		expect(screen.getByText("420")).toBeTruthy();
	});

	it("leaves the keyboard on the header beside a deleted column", async () => {
		await mount();
		const before = headers()[headers().indexOf("Cost") - 1] as string;
		await open("Cost");
		await press("Delete column");
		await press("Delete column");
		await waitFor(() =>
			expect(document.activeElement?.textContent).toBe(before),
		);
	});

	it("renames, moves and deletes a column of a later neod, but does not change it", async () => {
		await mount();
		await open("Related");
		expect(screen.queryByRole("button", { name: "Change type" })).toBeNull();
		expect(item("Rename")).toBeTruthy();
		expect(item("Move left")).toBeTruthy();
		expect(item("Delete column")).toBeTruthy();
	});

	it("adds a column and asks for its name", async () => {
		await mount();
		await press("Add a column");
		await userEvent.click(screen.getByRole("menuitem", { name: "Number" }));
		const input = await screen.findByRole("textbox", {
			name: "Name of the column",
		});
		await userEvent.clear(input);
		await userEvent.type(input, "Hours{Enter}");
		await waitFor(() => expect(headers().at(-1)).toBe("Hours"));
		expect(api.schema.columns.at(-1)).toMatchObject({
			name: "Hours",
			type: "number",
		});
	});

	it("is not there when the database may only be read", async () => {
		await mount({ readOnly: true });
		const grid = screen.getByRole("grid");
		// Only what opens an entry is left.
		expect(editingButtons(grid)).toEqual([]);
		expect(
			screen.queryByRole("button", { name: "Columns in this view" }),
		).toBeNull();
	});

	it("is not there offline", async () => {
		await mount();
		api.online(false);
		await waitFor(() =>
			expect(editingButtons(screen.getByRole("grid"))).toEqual([]),
		);
	});
});

describe("a change of type", () => {
	const choose = async () => {
		await open("Link");
		await press("Change type");
		await press("Number");
		return screen.findByRole("dialog", {
			name: "Change “Link” from Link to Number?",
		});
	};

	it("shows what would be lost and changes nothing before the yes", async () => {
		await mount();
		const dialog = await choose();
		await waitFor(() =>
			expect(dialog.textContent).toContain("example.com/tiles → empty"),
		);
		expect(dialog.textContent).toContain("Order tiles");
		expect(dialog.textContent).toContain("stays in the database’s history");
		expect(api.commands()).toEqual([]);
		await press("Cancel");
		expect(api.commands()).toEqual([]);
		expect(column(LINK)?.type).toBe("link");
	});

	it("changes it after the yes, and undo brings the old values back", async () => {
		await mount();
		await choose();
		await userEvent.click(
			await screen.findByRole("button", { name: "Change and empty 1 value" }),
		);
		await waitFor(() =>
			expect(api.schema.columns[1]).toMatchObject({ type: "number" }),
		);
		await screen.findByText("“Link” is now of the type Number");
		await undo();
		await waitFor(() => expect(column(LINK)?.type).toBe("link"));
		expect(await screen.findByText("example.com/tiles")).toBeTruthy();
	});

	it("shows the new list when values change while it is asked", async () => {
		await mount();
		const dialog = await choose();
		await screen.findByRole("button", { name: "Change and empty 1 value" });
		api.remote([
			{
				op: "entry.set",
				entry: entry.id,
				column: LINK,
				value: "example.com/other",
			},
		]);
		await waitFor(() =>
			expect(dialog.textContent).toContain("example.com/other → empty"),
		);
	});

	it("asks again when the values are others than the ones shown", async () => {
		await mount();
		const dialog = await choose();
		await screen.findByRole("button", { name: "Change and empty 1 value" });
		// Changed without the live connection telling.
		api.watchers.clear();
		api.remote([
			{
				op: "entry.set",
				entry: entry.id,
				column: LINK,
				value: "example.com/quiet",
			},
		]);
		await press("Change and empty 1 value");
		await waitFor(() =>
			expect(dialog.textContent).toContain("example.com/quiet → empty"),
		);
		expect(dialog.textContent).toContain("changed meanwhile");
		expect(api.commands()).toEqual([]);
	});

	it("does nothing when the database moved on unseen, and says so", async () => {
		await mount();
		const dialog = await choose();
		await screen.findByRole("button", { name: "Change and empty 1 value" });
		// Another device changed something the list does not show, and the live connection has not told.
		api.watchers.clear();
		api.remote([{ op: "column.rename", column: COST, name: "Price" }]);
		await press("Change and empty 1 value");
		await waitFor(() =>
			expect(dialog.textContent).toContain("changed meanwhile"),
		);
		expect(column(LINK)?.type).toBe("link");
		await press("Change and empty 1 value");
		await waitFor(() => expect(api.schema.columns[1]?.type).toBe("number"));
		expect(api.called<{ ifRev?: number }>("change").at(-1)?.ifRev).toBe(2);
	});

	it("says so when the column is deleted meanwhile", async () => {
		await mount();
		const dialog = await choose();
		api.remote([{ op: "column.delete", column: LINK }]);
		await waitFor(() =>
			expect(dialog.textContent).toContain(
				"This column was deleted meanwhile.",
			),
		);
		expect(screen.queryByRole("button", { name: /^Change and/ })).toBeNull();
	});
});

describe("another device while a menu or an editor is open", () => {
	it("keeps the typed name and says the column is gone", async () => {
		await mount();
		await open("Cost");
		await press("Rename");
		await userEvent.clear(screen.getByRole("textbox"));
		await userEvent.type(screen.getByRole("textbox"), "Half typ");
		api.remote([{ op: "column.delete", column: COST }]);
		await screen.findByText(/This column was deleted meanwhile\./);
		const input = screen.getByRole("textbox") as HTMLInputElement;
		expect(input.value).toBe("Half typ");
		await userEvent.click(document.body);
		expect(screen.getByRole("textbox")).toBeTruthy();
		expect(api.commands()).toEqual([]);
	});

	it("keeps the typed text of a cell whose column goes", async () => {
		await mount();
		await userEvent.click(screen.getByText("420"));
		await userEvent.clear(screen.getByRole("textbox"));
		await userEvent.type(screen.getByRole("textbox"), "555");
		api.remote([{ op: "column.delete", column: COST }]);
		await screen.findByText(/This column was deleted meanwhile\./);
		await userEvent.click(document.body);
		expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("555");
		expect(api.commands()).toEqual([]);
		await userEvent.click(screen.getByRole("textbox"));
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("says so in a menu that is open", async () => {
		await mount();
		await open("Cost");
		api.remote([{ op: "column.delete", column: COST }]);
		await screen.findByText(/This column was deleted meanwhile\./);
		expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
	});

	it("keeps the typed name when the connection is lost", async () => {
		await mount();
		await open("Cost");
		await press("Rename");
		await userEvent.type(screen.getByRole("textbox"), "x");
		api.online(false);
		await screen.findAllByText(/offline/i);
		expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe(
			"Costx",
		);
		expect((item("Save") as HTMLButtonElement).disabled).toBe(true);
	});
});

describe("on the phone, and where the focus goes", () => {
	it("closes a popup that cannot save, by a button of its own", async () => {
		mockViewport(false);
		await mount();
		await open("Cost");
		await press("Rename");
		await userEvent.type(screen.getByRole("textbox"), "x");
		api.online(false);
		await screen.findAllByText(/offline/i);
		await press("Close");
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("closes the editor of a cell whose column goes", async () => {
		mockViewport(false);
		await mount();
		await userEvent.click(screen.getByText("420"));
		api.remote([{ op: "column.delete", column: COST }]);
		await screen.findByText(/This column was deleted meanwhile\./);
		await press("Close");
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("gives the focus back to the + when its menu is left", async () => {
		await mount();
		await press("Add a column");
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(document.activeElement).toBe(item("Add a column")),
		);
	});

	it("keeps the focus in the database after a column is deleted", async () => {
		await mount();
		await open("Cost");
		await press("Delete column");
		await press("Delete column");
		await waitFor(() => expect(headers()).not.toContain("Cost"));
		await waitFor(() =>
			expect(document.activeElement?.closest(".db")).toBeTruthy(),
		);
	});
});

describe("choices", () => {
	const options = () => column(STATUS)?.options?.map((o) => o.name);
	const cell = () => screen.getByText("Idea").closest("td") as HTMLElement;

	it("are added while picking, and picked at once", async () => {
		await mount();
		await userEvent.click(cell());
		await userEvent.type(
			screen.getByRole("textbox", { name: "New choice" }),
			"Waiting{Enter}",
		);
		await waitFor(() => expect(options()).toEqual(["Idea", "Done", "Waiting"]));
		const id = column(STATUS)?.options?.[2]?.id;
		await waitFor(() =>
			expect(api.state.entries.get(entry.id)?.values[STATUS]).toBe(id),
		);
	});

	it("are renamed, coloured and ordered", async () => {
		await mount();
		await userEvent.click(cell());
		await press("Edit choices and colours");
		await pick("Done");
		await press("purple");
		await waitFor(() =>
			expect(column(STATUS)?.options?.[1]?.colour).toBe("purple"),
		);
		await press("Move up");
		await waitFor(() => expect(options()).toEqual(["Done", "Idea"]));
		await press("Rename");
		const input = screen.getByRole("textbox", { name: "Name of the choice" });
		await userEvent.clear(input);
		await userEvent.type(input, "Finished{Enter}");
		await waitFor(() => expect(options()).toEqual(["Finished", "Idea"]));
	});

	it("say what deleting does, and can be brought back", async () => {
		await mount();
		await userEvent.click(cell());
		await press("Edit choices and colours");
		await press("Idea");
		await press("Delete the choice");
		expect(screen.getByText(/Undo brings the choice back/)).toBeTruthy();
		expect(api.commands()).toEqual([]);
		await press("Delete “Idea”");
		await waitFor(() => expect(options()).toEqual(["Done"]));
		await screen.findByText("Deleted the choice “Idea”");
		await userEvent.keyboard("{Escape}");
		await undo();
		await waitFor(() => expect(options()).toEqual(["Idea", "Done"]));
		expect(cell()).toBeTruthy();
	});

	it("keep a typed name when another device deletes the choice", async () => {
		await mount();
		await open("Status");
		await press("Edit choices and colours");
		await pick("Done");
		await press("Rename");
		await userEvent.type(screen.getByRole("textbox"), "!");
		api.remote([{ op: "option.delete", column: STATUS, option: DONE }]);
		await screen.findByText(/This choice was deleted meanwhile\./);
		expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe(
			"Done!",
		);
	});
});
