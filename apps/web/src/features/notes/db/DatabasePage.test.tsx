import type { DbEntry, DbSchema, NoteNode } from "@neo/shared";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi, makeNote } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";

const NOTE = "text00000000";
const COST = "costaaaaaaaa";
const PAID = "paidaaaaaaaa";
const DUE = "dueaaaaaaaaa";
const STATUS = "statusaaaaaa";
const AREA = "areaaaaaaaaa";
const LINK = "linkaaaaaaaa";
const FILE = "fileaaaaaaaa";
const PAGE = "pageaaaaaaaa";
const LATER = "lateraaaaaaa";
const option = (id: string, name: string) => ({
	id: id.padEnd(12, "a"),
	name,
	colour: "blue" as const,
});

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: NOTE, name: "Note", type: "text" },
		{ id: COST, name: "Cost", type: "number" },
		{ id: PAID, name: "Paid", type: "checkbox" },
		{ id: DUE, name: "Due", type: "date" },
		{
			id: STATUS,
			name: "Status",
			type: "choice",
			options: [option("idea", "Idea"), option("done", "Done")],
		},
		{
			id: AREA,
			name: "Area",
			type: "choices",
			options: [option("roof", "Roof"), option("hall", "Hall")],
		},
		{ id: LINK, name: "Link", type: "link" },
		{ id: FILE, name: "Quote", type: "file" },
		{ id: PAGE, name: "Page", type: "page" },
		{ id: LATER, name: "Related", type: "relation" },
	],
	views: [{ id: "viewaaaaaaaa", name: "Table", kind: "table" }],
	roles: {},
};

let api: FakeNotesDbApi;
let entry: DbEntry;

async function mount(
	options: { readOnly?: boolean; entries?: DbEntry[] } = {},
) {
	entry = fakeEntry("Order tiles", { [COST]: 420 }, "1");
	api = new FakeNotesDbApi(schema, options.entries ?? [entry]);
	const notes = new FakeNotesApi();
	notes.db = api;
	const pages: NoteNode[] = [makeNote("plan", { title: "Spring plan" })];
	const view = render(
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage
					id={DB_ID}
					pages={pages}
					readOnly={options.readOnly ?? false}
				/>
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await screen.findByRole("grid");
	return view;
}

/** The cell of a column in the first entry's row. */
function cell(column: string, row = 0): HTMLElement {
	const grid = screen.getByRole("grid");
	const names = within(grid)
		.getAllByRole("columnheader")
		.map((h) => h.textContent);
	const line = within(grid).getAllByRole("row")[row + 1] as HTMLElement;
	return within(line).getAllByRole("gridcell")[
		names.indexOf(column)
	] as HTMLElement;
}
const value = (column: string) =>
	api.state.entries.get(entry.id)?.values[column];

beforeEach(() => {
	mockViewport(true);
});

describe("the table of a database", () => {
	it("is a grid with the columns and the entries, without accessibility faults", async () => {
		const { container } = await mount();
		expect(screen.getByRole("grid").getAttribute("aria-label")).toBeTruthy();
		expect(cell("Name").textContent).toContain("Order tiles");
		expect(cell("Cost").textContent).toBe("420");
		expect(cell("Related").textContent).toBe("Needs a newer neod");
		const result = await axe(container, {
			rules: {
				"color-contrast": { enabled: false },
				region: { enabled: false },
			},
		});
		expect(result.violations).toEqual([]);
	});

	it("moves with the arrows and has one tab stop", async () => {
		await mount();
		cell("Name").focus();
		await userEvent.keyboard("{ArrowRight}{ArrowRight}");
		expect(document.activeElement).toBe(cell("Cost"));
		expect(
			screen.getAllByRole("gridcell").filter((c) => c.tabIndex === 0),
		).toEqual([cell("Cost")]);
	});

	it("edits with Enter, saves with Enter and gives the focus back", async () => {
		await mount();
		cell("Cost").focus();
		await userEvent.keyboard("{Enter}");
		const input = screen.getByRole("textbox", { name: "Cost of Order tiles" });
		await userEvent.clear(input);
		await userEvent.type(input, "12,5{Enter}");
		await waitFor(() => expect(value(COST)).toBe(12.5));
		await waitFor(() => expect(document.activeElement).toBe(cell("Cost")));
	});

	it("leaves with Escape and changes nothing", async () => {
		await mount();
		cell("Name").focus();
		await userEvent.keyboard("{Enter}");
		await userEvent.type(screen.getByRole("textbox"), "xyz{Escape}");
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(api.commands()).toEqual([]);
		expect(document.activeElement).toBe(cell("Name"));
	});

	it("saves what was typed when the editor is left by clicking elsewhere", async () => {
		await mount();
		await userEvent.click(cell("Note"));
		await userEvent.type(screen.getByRole("textbox"), "call first");
		await userEvent.click(document.body);
		await waitFor(() => expect(value(NOTE)).toBe("call first"));
	});

	it("keeps what is being typed when another device changes things", async () => {
		await mount();
		await userEvent.click(cell("Note"));
		await userEvent.type(screen.getByRole("textbox"), "half");
		api.remote([
			{ op: "entry.set", entry: entry.id, column: NOTE, value: "theirs" },
			{ op: "entry.set", entry: entry.id, column: COST, value: 1 },
		]);
		await waitFor(() => expect(cell("Cost").textContent).toBe("1"));
		expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
			"half",
		);
	});

	it("does not send an editor that was only looked at", async () => {
		await mount();
		await userEvent.click(cell("Cost"));
		api.remote([{ op: "entry.set", entry: entry.id, column: COST, value: 7 }]);
		await userEvent.keyboard("{Enter}");
		expect(value(COST)).toBe(7);
		expect(api.commands()).toEqual([]);
	});

	it("keeps the editor open and says why when a number is not one", async () => {
		await mount();
		await userEvent.click(cell("Cost"));
		const input = screen.getByRole("textbox");
		await userEvent.clear(input);
		await userEvent.type(input, "many{Enter}");
		expect(
			screen.getByText(/^Type a number, such as 12 or 12,5\./),
		).toBeTruthy();
		expect(value(COST)).toBe(420);
	});

	it("ticks a box with Space and by a click", async () => {
		await mount();
		cell("Paid").focus();
		await userEvent.keyboard(" ");
		await waitFor(() => expect(value(PAID)).toBe(true));
		await userEvent.click(cell("Paid"));
		await waitFor(() => expect(value(PAID)).toBeUndefined());
	});

	it("picks one choice and several", async () => {
		await mount();
		await userEvent.click(cell("Status"));
		await userEvent.click(screen.getByRole("option", { name: "Done" }));
		await waitFor(() => expect(value(STATUS)).toBe("doneaaaaaaaa"));
		expect(screen.queryByRole("listbox")).toBeNull();
		await userEvent.click(cell("Area"));
		await userEvent.click(screen.getByRole("option", { name: "Roof" }));
		await userEvent.click(screen.getByRole("option", { name: "Hall" }));
		await waitFor(() =>
			expect(value(AREA)).toEqual(["roofaaaaaaaa", "hallaaaaaaaa"]),
		);
		expect(screen.getByRole("listbox")).toBeTruthy();
	});

	it("picks a day, with a time and an end", async () => {
		await mount();
		await userEvent.click(cell("Due"));
		await userEvent.click(screen.getByRole("button", { name: /^15 / }));
		await waitFor(() => expect(value(DUE)).toMatchObject({ time: false }));
		await userEvent.click(cell("Due"));
		await userEvent.click(
			screen.getByRole("checkbox", { name: "With a time" }),
		);
		await waitFor(() => expect(value(DUE)).toMatchObject({ time: true }));
		await userEvent.click(screen.getByRole("checkbox", { name: "End date" }));
		await waitFor(() => expect(value(DUE)).toHaveProperty("end"));
		await userEvent.click(
			screen.getByRole("button", { name: "Clear the date" }),
		);
		await waitFor(() => expect(value(DUE)).toBeUndefined());
	});

	it("types a link and shows it as one", async () => {
		await mount();
		await userEvent.click(cell("Link"));
		await userEvent.type(
			screen.getByRole("textbox"),
			"example.com/tiles{Enter}",
		);
		const link = await screen.findByRole("link", { name: "example.com/tiles" });
		expect(link.getAttribute("href")).toBe("https://example.com/tiles");
		expect(link.getAttribute("rel")).toContain("noopener");
	});

	it("uploads a file and takes it out again", async () => {
		await mount();
		await userEvent.click(cell("Quote"));
		await userEvent.upload(
			screen.getByLabelText("Upload a file…", { selector: "input" }),
			new File(["x"], "offer.pdf"),
		);
		await waitFor(() =>
			expect(value(FILE)).toMatchObject([{ name: "offer.pdf" }]),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Remove offer.pdf" }),
		);
		await waitFor(() => expect(value(FILE)).toBeUndefined());
	});

	it("refers to a page", async () => {
		await mount();
		await userEvent.click(cell("Page"));
		await userEvent.click(screen.getByRole("option", { name: "Spring plan" }));
		await waitFor(() => expect(cell("Page").textContent).toBe("Spring plan"));
	});

	it("empties a cell with Delete, but not the title", async () => {
		await mount();
		cell("Cost").focus();
		await userEvent.keyboard("{Delete}");
		await waitFor(() => expect(value(COST)).toBeUndefined());
		cell("Name").focus();
		await userEvent.keyboard("{Delete}");
		expect(api.commands()).toHaveLength(1);
	});

	it("undoes and redoes with the keyboard", async () => {
		await mount();
		cell("Cost").focus();
		await userEvent.keyboard("{Delete}");
		await waitFor(() => expect(value(COST)).toBeUndefined());
		await userEvent.keyboard("{Control>}z{/Control}");
		await waitFor(() => expect(value(COST)).toBe(420));
		await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
		await waitFor(() => expect(value(COST)).toBeUndefined());
	});

	it("offers to undo a saved change", async () => {
		await mount();
		cell("Cost").focus();
		await userEvent.keyboard("{Delete}");
		await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
		await waitFor(() => expect(value(COST)).toBe(420));
	});

	it("says why a change is refused and shows the old value", async () => {
		await mount();
		api.failNext.set("change", new Error("This database is full."));
		cell("Cost").focus();
		await userEvent.keyboard("{Delete}");
		expect(await screen.findByText("This database is full.")).toBeTruthy();
		expect(cell("Cost").textContent).toBe("420");
		expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
	});

	it("adds an entry at the end and asks for its name", async () => {
		await mount();
		await userEvent.click(screen.getByRole("button", { name: "New entry" }));
		const input = await screen.findByRole("textbox", {
			name: "Name of New entry",
		});
		await userEvent.keyboard("Paint the hall{Enter}");
		expect(input.isConnected).toBe(false);
		await waitFor(() =>
			expect(cell("Name", 1).textContent).toBe("Paint the hall"),
		);
		await waitFor(() =>
			expect(api.entryList().map((e) => e.title)).toContain("Paint the hall"),
		);
	});

	it("says so when there are no entries, with a way to begin", async () => {
		await mount({ entries: [] });
		expect(screen.getByText("No entries yet")).toBeTruthy();
		expect(
			screen.getAllByRole("button", { name: "New entry" }).length,
		).toBeGreaterThan(0);
	});

	it("changes nothing when it may only be read", async () => {
		await mount({ readOnly: true });
		expect(
			screen.getByRole<HTMLButtonElement>("button", { name: "New entry" })
				.disabled,
		).toBe(true);
		await userEvent.click(cell("Cost"));
		cell("Cost").focus();
		await userEvent.keyboard("{Enter}{Delete} ");
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(api.commands()).toEqual([]);
	});

	it("loads the next part of a long database", async () => {
		const entries = ["1", "2", "3"].map((n) => fakeEntry(`E${n}`, {}, n));
		entry = entries[0] as DbEntry;
		api = new FakeNotesDbApi(schema, entries);
		api.pageSize = 2;
		const notes = new FakeNotesApi();
		notes.db = api;
		render(
			<ToastProvider>
				<NotesApiContext.Provider value={notes}>
					<DatabasePage id={DB_ID} pages={[]} readOnly={false} />
				</NotesApiContext.Provider>
			</ToastProvider>,
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Load 100 more" }),
		);
		expect(await screen.findByText("E3")).toBeTruthy();
	});

	it("shows an error with a way to try again", async () => {
		api = new FakeNotesDbApi(schema, []);
		api.failNext.set("get", new Error("No answer"));
		const notes = new FakeNotesApi();
		notes.db = api;
		render(
			<ToastProvider>
				<NotesApiContext.Provider value={notes}>
					<DatabasePage id={DB_ID} pages={[]} readOnly={false} />
				</NotesApiContext.Provider>
			</ToastProvider>,
		);
		await userEvent.click(
			await screen.findByRole("button", { name: /retry|try again/i }),
		);
		expect(await screen.findByRole("grid")).toBeTruthy();
	});
});
