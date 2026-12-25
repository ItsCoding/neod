// What a person typed into a cell and neod does not take: it is never thrown away, and never holds anybody.
import type { DbEntry, DbSchema } from "@neo/shared";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { TitleDialog } from "../dialogs";
import { installEditorDom } from "../editor/test-dom";
import { FakeNotesServer } from "../editor/test-socket";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";
import { forgetAllTyped } from "./kept";
import { NewDatabaseDialog } from "./NewDatabaseDialog";
import { storeOf } from "./store";

const COST = "costaaaaaaaa";
const TEXT = "textaaaaaaaa";
const LINK = "linkaaaaaaaa";

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: COST, name: "Cost", type: "number" },
		{ id: TEXT, name: "Note", type: "text" },
		{ id: LINK, name: "Link", type: "link" },
	],
	views: [{ id: "viewaaaaaaaa", name: "Table", kind: "table" }],
	roles: {},
};

let api: FakeNotesDbApi;
let notes: FakeNotesApi;
let server: FakeNotesServer;
let entries: DbEntry[];

function page() {
	return (
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage
					createSocket={server.createSocket}
					id={DB_ID}
					name="House jobs"
					pages={[]}
					readOnly={false}
				/>
			</NotesApiContext.Provider>
		</ToastProvider>
	);
}

/** The database alone, or nothing: as when another page is chosen. */
function Host({ shown }: { shown: boolean }) {
	return (
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				{shown ? (
					<DatabasePage
						createSocket={server.createSocket}
						id={DB_ID}
						name="House jobs"
						pages={[]}
						readOnly={false}
					/>
				) : (
					<p>Another page</p>
				)}
			</NotesApiContext.Provider>
		</ToastProvider>
	);
}

async function mount() {
	const view = render(page());
	await screen.findByRole("grid");
	return view;
}

const first = () => entries[0] as DbEntry;
const stored = () => api.entryList().find((e) => e.id === first().id);
const cell = (column: string, entry = first()) =>
	document.querySelector<HTMLElement>(
		`[data-cell="${entry.id}:${column}"]`,
	) as HTMLElement;
const field = (name = "Cost") =>
	screen.getByRole<HTMLInputElement>("textbox", {
		name: `${name} of Order tiles`,
	});
const noField = (name = "Cost") =>
	screen.queryByRole("textbox", { name: `${name} of Order tiles` });

async function typeInto(column: string, name: string, text: string) {
	await userEvent.click(cell(column));
	const input = await screen.findByRole<HTMLInputElement>("textbox", {
		name: `${name} of Order tiles`,
	});
	await userEvent.clear(input);
	if (text.length > 100) fireEvent.change(input, { target: { value: text } });
	else if (text) await userEvent.type(input, text);
	return input;
}
const elsewhere = () => userEvent.click(document.body);
const escapeSays = () =>
	document.querySelector(".db-pop [role=alert]")?.textContent;

beforeEach(() => {
	mockViewport(true);
	installEditorDom();
	localStorage.clear();
	forgetAllTyped();
	server = new FakeNotesServer();
	entries = [
		fakeEntry("Order tiles", { [COST]: 420 }, "1"),
		fakeEntry("Fix the tap", {}, "2"),
	];
	api = new FakeNotesDbApi(schema, entries);
	notes = new FakeNotesApi();
	notes.db = api;
});

describe("a value that is not accepted", () => {
	it("stays at its field, with why, when something else is clicked", async () => {
		await mount();
		await typeInto(COST, "Cost", "twelve");
		await elsewhere();
		expect(field().value).toBe("twelve");
		expect(escapeSays()).toBe(
			"Type a number, such as 12 or 12,5. Escape to discard.",
		);
		expect(api.called("change")).toEqual([]);
	});

	it("says the limit and how long the text is", async () => {
		await mount();
		await typeInto(TEXT, "Note", "x".repeat(20_500));
		await elsewhere();
		expect(field("Note").value).toHaveLength(20_500);
		expect(escapeSays()).toBe(
			"A text can have up to 20,000 characters, this has 20,500. Escape to discard.",
		);
	});

	it("says it for a title that is empty or too long, and a link that is refused", async () => {
		await mount();
		await typeInto("title", "Name", "");
		await elsewhere();
		expect(escapeSays()).toBe("Give it a title. Escape to discard.");
		fireEvent.change(field("Name"), { target: { value: "y".repeat(214) } });
		await elsewhere();
		expect(escapeSays()).toBe(
			"A title can have up to 200 characters, this has 214. Escape to discard.",
		);
		await userEvent.keyboard("{Escape}");
		await typeInto(LINK, "Link", "file:///etc");
		await elsewhere();
		expect(escapeSays()).toBe(
			"Only http, https and mailto links. Escape to discard.",
		);
		expect(api.called("change")).toEqual([]);
	});

	it("is given up with Escape or Discard, and only then", async () => {
		await mount();
		await typeInto(COST, "Cost", "twelve{Enter}");
		expect(field().value).toBe("twelve");
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(noField()).toBeNull());
		await userEvent.click(cell(COST));
		expect(field().value).toBe("420");
		await userEvent.clear(field());
		await userEvent.type(field(), "no{Enter}");
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		await waitFor(() => expect(noField()).toBeNull());
		await userEvent.click(cell(COST));
		expect(field().value).toBe("420");
		expect(api.called("change")).toEqual([]);
	});

	it("stays when another cell or a new entry is asked for, with the focus back at it", async () => {
		await mount();
		await typeInto(COST, "Cost", "twelve");
		await userEvent.click(cell(TEXT));
		await waitFor(() => expect(document.activeElement).toBe(field()));
		expect(field().value).toBe("twelve");
		expect(noField("Note")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "New entry" }));
		expect(field().value).toBe("twelve");
		expect(api.called("change")).toEqual([]);
		// Put right, it is saved and the next cell opens.
		await userEvent.clear(field());
		await userEvent.type(field(), "12");
		await userEvent.click(cell(TEXT));
		await waitFor(() => expect(stored()?.values[COST]).toBe(12));
		expect(noField()).toBeNull();
	});

	it("can be tapped away from on the phone only with Discard", async () => {
		mockViewport(false);
		await mount();
		await typeInto(COST, "Cost", "twelve");
		const scrim = document.querySelector(".menu-scrim") as HTMLElement;
		await userEvent.click(scrim);
		expect(field().value).toBe("twelve");
		// No keyboard with an Escape key there: the button is the way.
		expect(escapeSays()).toBe("Type a number, such as 12 or 12,5.");
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		await waitFor(() => expect(noField()).toBeNull());
	});

	it("keeps the panel of the entry open, also for the next entry", async () => {
		await mount();
		await userEvent.click(
			screen.getByRole("button", { name: "Open Order tiles" }),
		);
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		await userEvent.click(
			within(panel).getByRole("button", { name: "Cost 420" }),
		);
		await userEvent.clear(field());
		await userEvent.type(field(), "twelve");
		for (const name of ["Close", "Next entry", "Delete entry"]) {
			await userEvent.click(within(panel).getByRole("button", { name }));
			expect(field().value).toBe("twelve");
		}
		expect(
			within(panel).getByRole("button", { name: /^Name: Order tiles/ }),
		).toBeTruthy();
		expect(api.called("change")).toEqual([]);
	});

	it("is kept when the page is left, and is there again in the cell", async () => {
		const view = render(<Host shown />);
		await screen.findByRole("grid");
		await typeInto(COST, "Cost", "twelve");
		view.rerender(<Host shown={false} />);
		expect(
			await screen.findByText(/Not saved: Cost of Order tiles\./),
		).toBeTruthy();
		view.rerender(<Host shown />);
		await screen.findByRole("grid");
		await userEvent.click(cell(COST));
		expect(field().value).toBe("twelve");
		expect(escapeSays()).toContain("Type a number");
	});

	it("that is accepted is saved when the page is left", async () => {
		const view = render(<Host shown />);
		await screen.findByRole("grid");
		await typeInto(COST, "Cost", "99");
		view.rerender(<Host shown={false} />);
		await waitFor(() => expect(stored()?.values[COST]).toBe(99));
	});

	it.each([
		["row", () => ({ op: "entry.delete" as const, entry: first().id, at: 9 })],
		["column", () => ({ op: "column.delete" as const, column: COST })],
	])("stays when another device takes the %s away", async (_, command) => {
		await mount();
		await typeInto(COST, "Cost", "99");
		act(() => api.remote([command()]));
		await screen.findByText(/deleted/);
		await elsewhere();
		expect(field().value).toBe("99");
		await userEvent.click(cell(TEXT, entries[1]));
		expect(field().value).toBe("99");
		expect(api.called("change")).toEqual([]);
		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		await waitFor(() => expect(noField()).toBeNull());
	});

	it("stays while offline, and Close keeps it for later", async () => {
		await mount();
		await typeInto(COST, "Cost", "99");
		act(() => api.online(false));
		await elsewhere();
		expect(field().value).toBe("99");
		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		await waitFor(() => expect(noField()).toBeNull());
		act(() => api.online(true));
		await waitFor(() => expect(screen.queryByText("Offline")).toBeNull());
		await userEvent.click(cell(COST));
		expect(field().value).toBe("99");
		await userEvent.type(field(), "{Enter}");
		await waitFor(() => expect(stored()?.values[COST]).toBe(99));
	});

	it("lets a cell that was only looked at go, also offline", async () => {
		await mount();
		await userEvent.click(cell(COST));
		act(() => api.online(false));
		await elsewhere();
		await waitFor(() => expect(noField()).toBeNull());
	});
});

/** Whether the browser would ask before a reload or before the tab is closed. */
const asks = () => {
	const event = new Event("beforeunload", { cancelable: true });
	window.dispatchEvent(event);
	return event.defaultPrevented;
};

describe("a reload or a closed tab", () => {
	it("asks while a cell editor holds other text than what is saved", async () => {
		await mount();
		expect(asks()).toBe(false);
		await userEvent.click(cell(COST));
		expect(asks()).toBe(false);
		await userEvent.type(field(), "1");
		expect(asks()).toBe(true);
		// Back to what is saved: nothing to lose.
		await userEvent.clear(field());
		await userEvent.type(field(), "420,0");
		expect(asks()).toBe(false);
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(noField()).toBeNull());
		expect(asks()).toBe(false);
	});

	it("asks for a new choice that is being typed", async () => {
		api = new FakeNotesDbApi(
			{
				...schema,
				columns: [{ id: TEXT, name: "Room", type: "choice", options: [] }],
			},
			entries,
		);
		notes.db = api;
		await mount();
		await userEvent.click(cell(TEXT));
		const input = await screen.findByRole("textbox", { name: "New choice" });
		expect(asks()).toBe(false);
		await userEvent.type(input, "Hall");
		expect(asks()).toBe(true);
	});

	it("asks while typed text is only kept in this window", async () => {
		const view = render(<Host shown />);
		await screen.findByRole("grid");
		await typeInto(COST, "Cost", "twelve");
		view.rerender(<Host shown={false} />);
		expect(asks()).toBe(true);
		view.rerender(<Host shown />);
		await screen.findByRole("grid");
		await userEvent.click(cell(COST));
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(noField()).toBeNull());
		expect(asks()).toBe(false);
	});
});

describe("a double click on a cell", () => {
	it.each([
		["desktop", true],
		["phone", false],
	])("opens its editor, which stays (%s)", async (_, desktop) => {
		mockViewport(desktop);
		await mount();
		await userEvent.dblClick(cell(TEXT));
		await new Promise((done) => requestAnimationFrame(done));
		expect(field("Note")).toBeTruthy();
		expect(api.called("change")).toEqual([]);
	});
});

it("keeps the sheet on the phone, where the second tap lands behind it", async () => {
	mockViewport(false);
	await mount();
	cell(TEXT).getBoundingClientRect = () => new DOMRect(0, 0, 100, 30);
	await userEvent.click(cell(TEXT));
	const scrim = () => document.querySelector(".menu-scrim") as HTMLElement;
	const tap = (clientY: number) =>
		userEvent.pointer({
			keys: "[MouseLeft]",
			target: scrim(),
			coords: { clientX: 10, clientY },
		});
	await tap(10);
	expect(field("Note")).toBeTruthy();
	await tap(300);
	await waitFor(() => expect(noField("Note")).toBeNull());
});

describe("Ctrl+Z beside the text of an entry's page", () => {
	it("goes to the text that had the keyboard last, not to the database", async () => {
		entries[0] = { ...(entries[0] as DbEntry), pageId: "pageaaaaaaa1" };
		api = new FakeNotesDbApi(schema, entries);
		notes.db = api;
		await mount();
		await typeInto(COST, "Cost", "99");
		await userEvent.keyboard("{Enter}");
		await userEvent.click(
			screen.getByRole("button", { name: "Open Order tiles" }),
		);
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		const text = await within(panel).findByRole(
			"textbox",
			{ name: "Note text" },
			{ timeout: 10_000 },
		);
		await userEvent.click(text);
		await userEvent.keyboard("Tiles");
		await userEvent.click(panel);
		expect(document.activeElement).toBe(panel);
		const sent = api.called("change").length;
		// (the editor reads the old key codes, which userEvent does not set)
		const left = fireEvent.keyDown(panel, {
			key: "z",
			keyCode: 90,
			ctrlKey: true,
		});
		// The text took the key, and nothing went to the database.
		expect(left).toBe(false);
		expect(within(panel).getByRole("button", { name: "Cost 99" })).toBeTruthy();
		expect(api.called("change")).toHaveLength(sent);
	});
});

describe("Escape in the text of an entry's page", () => {
	it("selects the block, then closes the panel with the focus back at the row", async () => {
		entries[0] = { ...(entries[0] as DbEntry), pageId: "pageaaaaaaa1" };
		api = new FakeNotesDbApi(schema, entries);
		notes.db = api;
		await mount();
		await userEvent.click(
			screen.getByRole("button", { name: "Open Order tiles" }),
		);
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		const text = await within(panel).findByRole(
			"textbox",
			{
				name: "Note text",
			},
			{ timeout: 10_000 },
		);
		await userEvent.click(text);
		await userEvent.keyboard("Tiles");
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(document.activeElement?.className).toBe("slate-shadow-input"),
		);
		expect(screen.queryByRole("dialog")).toBeTruthy();
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(cell("title")));
	});
});

describe("a name that is not accepted", () => {
	const ROOM = "roomaaaaaaaa";
	const HALL = "hallaaaaaaaa";
	const long = "n".repeat(201);
	const TOO_LONG =
		"A name can have up to 100 characters, this has 201. Escape to discard.";
	const press = (name: string | RegExp) =>
		userEvent.click(screen.getByRole("button", { name }));
	const paste = (name: string) =>
		fireEvent.change(screen.getByRole("textbox", { name }), {
			target: { value: long },
		});
	const value = (name: string) =>
		screen.getByRole<HTMLInputElement>("textbox", { name }).value;
	const head = (name: string) =>
		within(screen.getByRole("grid")).getByRole("button", { name });
	const open: [string, string, () => Promise<void>][] = [
		[
			"column",
			"Name of the column",
			async () => {
				await userEvent.click(head("Cost"));
				await press(/Rename/);
			},
		],
		[
			"view",
			"Name of the view",
			async () => {
				await press("View options: Table");
				await press("Rename");
			},
		],
		[
			"new choice in a column's list",
			"Name of the new choice",
			async () => {
				await userEvent.click(head("Room"));
				await press(/choices/i);
				await press("Add a choice");
			},
		],
		[
			"choice",
			"Name of the choice",
			async () => {
				await userEvent.click(cell(ROOM));
				await press("Edit choices and colours");
				await press("Rename");
			},
		],
		[
			"new choice in a cell",
			"New choice",
			async () => {
				await userEvent.click(cell(ROOM));
			},
		],
	];

	beforeEach(() => {
		api = new FakeNotesDbApi(
			{
				...schema,
				columns: [
					...schema.columns,
					{
						id: ROOM,
						name: "Room",
						type: "choice",
						options: [{ id: HALL, name: "Hall", colour: "gray" }],
					},
				],
			},
			entries,
		);
		notes.db = api;
	});

	it.each(open)("of a %s stays, with why", async (_, name, begin) => {
		await mount();
		await begin();
		paste(name);
		await elsewhere();
		expect(value(name)).toBe(long);
		expect(escapeSays()).toBe(TOO_LONG);
		// Another header does not take its place.
		await userEvent.click(head("Note"));
		expect(value(name)).toBe(long);
		expect(api.called("change")).toEqual([]);
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(screen.queryByRole("textbox", { name })).toBeNull(),
		);
		expect(api.called("change")).toEqual([]);
	});

	it("of a choice is not lost by Done or by picking another one", async () => {
		await mount();
		await userEvent.click(cell(ROOM));
		await press("Edit choices and colours");
		await press("Rename");
		paste("Name of the choice");
		await press("Done");
		await userEvent.click(
			screen.getByRole("button", { name: "Hall", pressed: true }),
		);
		expect(value("Name of the choice")).toBe(long);
		await press("Discard");
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(api.called("change")).toEqual([]);
	});
});

describe("an end before the start", () => {
	const WHEN = "whenaaaaaaaa";
	const stored = () => api.entryList()[0]?.values[WHEN];
	beforeEach(() => {
		entries[0] = {
			...(entries[0] as DbEntry),
			values: {
				[WHEN]: { time: false, start: "2026-12-20", end: "2026-12-22" },
			},
		};
		api = new FakeNotesDbApi(
			{ ...schema, columns: [{ id: WHEN, name: "When", type: "date" }] },
			entries,
		);
		notes.db = api;
	});

	it("is said for a day, and nothing changes", async () => {
		await mount();
		await userEvent.click(cell(WHEN));
		await userEvent.click(screen.getByRole("button", { name: "End" }));
		await userEvent.click(
			screen.getByRole("button", { name: "15 December 2026" }),
		);
		expect(escapeSays()).toBe("The end is before the start.");
		expect(api.called("change")).toEqual([]);
		await userEvent.click(
			screen.getByRole("button", { name: "24 December 2026" }),
		);
		await waitFor(() =>
			expect(stored()).toMatchObject({
				start: "2026-12-20",
				end: "2026-12-24",
			}),
		);
		expect(escapeSays()).toBeUndefined();
	});

	it("is said for a typed time, which stays until it is put right or given up", async () => {
		const at = (hour: number) => new Date(2026, 11, 20, hour).getTime();
		api.remote([
			{
				op: "entry.set",
				entry: first().id,
				column: WHEN,
				value: { time: true, start: at(14), end: at(15) },
			},
		]);
		await mount();
		await userEvent.click(cell(WHEN));
		const end = screen.getByLabelText<HTMLInputElement>("End time");
		act(() => end.focus());
		fireEvent.change(end, { target: { value: "09:00" } });
		await elsewhere();
		expect(screen.getByLabelText<HTMLInputElement>("End time").value).toBe(
			"09:00",
		);
		expect(escapeSays()).toBe(
			"The end is before the start. Escape to discard.",
		);
		expect(api.called("change")).toEqual([]);
		fireEvent.change(end, { target: { value: "16:00" } });
		await elsewhere();
		await waitFor(() =>
			expect(stored()).toMatchObject({ start: at(14), end: at(16) }),
		);
		expect(api.called("change")).toHaveLength(1);
	});
});

describe("the focus around the choices of a cell", () => {
	it("goes into the choices and back to what led there", async () => {
		api = new FakeNotesDbApi(
			{
				...schema,
				columns: [
					{
						id: TEXT,
						name: "Room",
						type: "choice",
						options: [{ id: "hallaaaaaaaa", name: "Hall", colour: "gray" }],
					},
				],
			},
			entries,
		);
		notes.db = api;
		await mount();
		await userEvent.click(cell(TEXT));
		const edit = () =>
			screen.getByRole("button", { name: "Edit choices and colours" });
		await userEvent.click(edit());
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("button", { name: "Add a choice" }),
			),
		);
		await userEvent.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(document.activeElement).toBe(edit()));
	});
});

describe("a value of the filter", () => {
	const open = async () => {
		await mount();
		await userEvent.click(screen.getByRole("button", { name: "Filter" }));
		await userEvent.click(
			screen.getByRole("button", { name: "Add a condition" }),
		);
	};
	const conditions = () => api.schema.views[0]?.filter?.conditions;

	it("applies when the panel is closed with Escape", async () => {
		await open();
		await userEvent.type(
			screen.getByRole("textbox", { name: "Value" }),
			"tiles",
		);
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(conditions()).toMatchObject([{ value: "tiles" }]),
		);
	});

	it.each(["{Escape}", "click"])(
		"that was never given leaves no chip and no condition (%s)",
		async (how) => {
			await open();
			expect(screen.queryByRole("button", { name: /Remove the/ })).toBeNull();
			if (how === "click") await elsewhere();
			else await userEvent.keyboard(how);
			await waitFor(() => expect(conditions() ?? []).toEqual([]));
			expect(screen.queryByRole("button", { name: /Remove the/ })).toBeNull();
		},
	);
});

it("has the keyboard in the editor after a double click, also without a text field", async () => {
	api = new FakeNotesDbApi(
		{ ...schema, columns: [{ id: TEXT, name: "When", type: "date" }] },
		entries,
	);
	notes.db = api;
	await mount();
	await userEvent.dblClick(cell(TEXT));
	await waitFor(() =>
		expect(document.activeElement?.closest(".db-pop")).not.toBeNull(),
	);
});

it("moves through the days of a month as a grid does", async () => {
	// Where the week starts on Monday.
	const language = vi
		.spyOn(navigator, "language", "get")
		.mockReturnValue("en-GB");
	entries[0] = {
		...(entries[0] as DbEntry),
		values: { [TEXT]: { time: false, start: "2026-12-16" } },
	};
	api = new FakeNotesDbApi(
		{ ...schema, columns: [{ id: TEXT, name: "When", type: "date" }] },
		entries,
	);
	notes.db = api;
	await mount();
	await userEvent.click(cell(TEXT));
	const grid = screen.getByRole("grid", { name: "December 2026" });
	const at = () => document.activeElement?.getAttribute("aria-label");
	expect(at()).toBe("16 December 2026");
	for (const [key, day] of [
		["ArrowRight", "17 December 2026"],
		["Home", "14 December 2026"],
		["End", "20 December 2026"],
		["PageDown", "20 January 2027"],
		["PageUp", "20 December 2026"],
	]) {
		await userEvent.keyboard(`{${key}}`);
		await waitFor(() => expect(at()).toBe(day));
	}
	const stops = [...document.querySelectorAll<HTMLElement>(".db-day")].filter(
		(d) => d.tabIndex === 0,
	);
	expect(stops).toHaveLength(1);
	expect(within(grid).getAllByRole("row").length).toBeGreaterThanOrEqual(6);
	language.mockRestore();
});

it("asks neod nothing more about an entry that was deleted for good", async () => {
	await mount();
	const id = first().id;
	const store = storeOf(api, DB_ID);
	store.start();
	await waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
	await store.show(id);
	store.send([{ op: "entry.delete", entry: id, at: 9 }]);
	store.send([{ op: "entry.purge", entry: id }]);
	await waitFor(() => expect(api.entryList()).toHaveLength(1));
	await store.reload();
	const asked = () => api.calls.filter((c) => c.name === "entry").length;
	const before = asked();
	await store.reload();
	await store.reload();
	expect(asked()).toBe(before);
	store.stop();
});

const setCost = (value: number) => ({
	op: "entry.set" as const,
	entry: first().id,
	column: COST,
	value,
});
const says = () => document.querySelector(".db-pop")?.textContent ?? "";
const closeEditor = () => waitFor(() => expect(noField()).toBeNull());

describe("a value kept from earlier", () => {
	/** "99" typed with no connection and the page left; `newer`: what another window saved meanwhile. */
	async function kept(newer?: number) {
		const view = render(<Host shown />);
		await screen.findByRole("grid");
		await typeInto(COST, "Cost", "99");
		act(() => api.online(false));
		view.rerender(<Host shown={false} />);
		if (newer !== undefined) act(() => api.remote([setCost(newer)]));
		view.rerender(<Host shown />);
		await screen.findByRole("grid");
		return view;
	}
	const now = () => stored()?.values[COST];
	const stillOffered = async (saved: number) => {
		await closeEditor();
		expect(now()).toBe(saved);
		expect(api.called("change")).toEqual([]);
		expect(asks()).toBe(true);
		await userEvent.click(cell(COST));
		expect(field().value).toBe("99");
	};

	it.each([
		["a click elsewhere", () => elsewhere()],
		["Tab", () => userEvent.tab().then(() => userEvent.tab())],
		["another cell", () => userEvent.click(cell(TEXT, entries[1]))],
	])("stays kept, over a newer one, when left by %s", async (_, leave) => {
		await kept(500);
		await userEvent.click(cell(COST));
		expect(field().value).toBe("99");
		expect(says()).toContain("Not saved yet. Now: 500.");
		await leave();
		if (noField("Cost") === null) await stillOffered(500);
		else expect(now()).toBe(500);
		expect(api.called("change")).toEqual([]);
	});

	it("stays kept when the page is left again", async () => {
		const view = await kept(500);
		await userEvent.click(cell(COST));
		view.rerender(<Host shown={false} />);
		expect(now()).toBe(500);
		view.rerender(<Host shown />);
		await screen.findByRole("grid");
		await userEvent.click(cell(COST));
		expect(field().value).toBe("99");
		expect(api.called("change")).toEqual([]);
	});

	it("stays kept when the panel of the entry is closed", async () => {
		await kept(500);
		await userEvent.click(
			screen.getByRole("button", { name: "Open Order tiles" }),
		);
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		await userEvent.click(
			within(panel).getByRole("button", { name: "Cost 500" }),
		);
		expect(field().value).toBe("99");
		expect(says()).toContain("Not saved yet. Now: 500.");
		await userEvent.click(within(panel).getByRole("button", { name: "Close" }));
		await stillOffered(500);
	});

	it("is not saved by leaving also when nothing else changed", async () => {
		await kept();
		await userEvent.click(cell(COST));
		expect(says()).toContain("Not saved yet.");
		expect(says()).not.toContain("Now:");
		await elsewhere();
		await stillOffered(420);
	});

	it.each([
		["Enter", () => userEvent.type(field(), "{Enter}"), 99],
		[
			"Save",
			() => userEvent.click(screen.getByRole("button", { name: "Save" })),
			99,
		],
		["typing on", () => userEvent.type(field(), "1").then(elsewhere), 991],
	])("is saved by %s", async (_, act_, expected) => {
		await kept(500);
		await userEvent.click(cell(COST));
		await act_();
		await waitFor(() => expect(now()).toBe(expected));
		await closeEditor();
		expect(asks()).toBe(false);
	});

	it("is given up with Discard", async () => {
		await kept(500);
		await userEvent.click(cell(COST));
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		await closeEditor();
		expect(asks()).toBe(false);
		expect(now()).toBe(500);
	});

	it.each([
		["row", () => ({ op: "entry.delete" as const, entry: first().id, at: 9 })],
		["column", () => ({ op: "column.delete" as const, column: COST })],
		[
			"type of the column",
			() => ({
				op: "column.changeType" as const,
				column: COST,
				to: { id: "costbbbbbbbb", name: "Cost", type: "text" as const },
			}),
		],
	])("is forgotten, and said, when the %s is gone", async (_, command) => {
		const view = render(<Host shown />);
		await screen.findByRole("grid");
		await typeInto(COST, "Cost", "99");
		act(() => api.online(false));
		view.rerender(<Host shown={false} />);
		act(() => api.remote([command()]));
		view.rerender(<Host shown />);
		expect(
			await screen.findByText(/Cost of Order tiles.*What you typed is gone/),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy text" })).toBeTruthy();
		expect(asks()).toBe(false);
	});

	it("is forgotten when its entry goes while the database is open", async () => {
		await mount();
		await typeInto(COST, "Cost", "99");
		act(() => api.online(false));
		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		act(() => api.online(true));
		act(() => api.remote([{ op: "entry.delete", entry: first().id, at: 9 }]));
		expect(
			await screen.findByText(/Cost of Order tiles.*What you typed is gone/),
		).toBeTruthy();
		expect(asks()).toBe(false);
	});

	it("is forgotten when the entry was deleted for good", async () => {
		const view = render(<Host shown />);
		await screen.findByRole("grid");
		await typeInto(COST, "Cost", "99");
		act(() => api.online(false));
		view.rerender(<Host shown={false} />);
		act(() => api.purge(first().id));
		view.rerender(<Host shown />);
		expect(
			await screen.findByText(/Cost of Order tiles.*What you typed is gone/),
		).toBeTruthy();
		expect(asks()).toBe(false);
	});
});

describe("a typed name or time", () => {
	const ROOM = "roomaaaaaaaa";
	const HALL = "hallaaaaaaaa";
	const WHEN = "whenaaaaaaaa";
	const press = (name: string | RegExp) =>
		userEvent.click(screen.getByRole("button", { name }));
	const input = (name: string) =>
		screen.getByRole<HTMLInputElement>("textbox", { name });
	const head = (name: string) =>
		within(screen.getByRole("grid")).getByRole("button", { name });
	const room = () => api.schema.columns.find((c) => c.id === ROOM);
	const at = (hour: number) => new Date(2026, 11, 20, hour).getTime();

	beforeEach(() => {
		entries[0] = {
			...(entries[0] as DbEntry),
			values: { [WHEN]: { time: true, start: at(14), end: at(15) } },
		};
		api = new FakeNotesDbApi(
			{
				...schema,
				columns: [
					...schema.columns,
					{
						id: ROOM,
						name: "Room",
						type: "choice",
						options: [{ id: HALL, name: "Hall", colour: "gray" }],
					},
					{ id: WHEN, name: "When", type: "date" },
				],
			},
			entries,
		);
		notes.db = api;
	});

	type Kind = [
		string,
		string,
		() => Promise<unknown>,
		() => Promise<unknown>,
		() => unknown,
	];
	const column = async () => {
		await userEvent.click(head("Cost"));
		await press(/Rename/);
	};
	const view = async () => {
		await press("View options: Table");
		await press("Rename");
	};
	const listAdd = async () => {
		await userEvent.click(head("Room"));
		await press(/choices/i);
	};
	const choice = async () => {
		await userEvent.click(cell(ROOM));
		await press("Edit choices and colours");
		await press("Rename");
	};
	const newChoice = () => userEvent.click(cell(ROOM));
	const names = () => room()?.options?.map((o) => o.name);
	const kinds: Kind[] = [
		[
			"column",
			"Name of the column",
			column,
			column,
			() => api.schema.columns.find((c) => c.id === COST)?.name,
		],
		["view", "Name of the view", view, view, () => api.schema.views[0]?.name],
		[
			"new choice in a column's list",
			"Name of the new choice",
			async () => {
				await listAdd();
				await press("Add a choice");
			},
			listAdd,
			() => names()?.[1],
		],
		["choice", "Name of the choice", choice, choice, () => names()?.[0]],
		[
			"new choice in a cell",
			"New choice",
			newChoice,
			newChoice,
			() => names()?.[1],
		],
	];
	const type = async (name: string) => {
		await userEvent.clear(input(name));
		await userEvent.type(input(name), "Porch");
	};

	it.each(kinds)("of a %s makes a reload ask", async (_, name, begin) => {
		await mount();
		await begin();
		expect(asks()).toBe(false);
		await type(name);
		expect(asks()).toBe(true);
	});

	it.each(kinds)(
		"of a %s is saved when the page is left",
		async (_, name, begin, __, saved) => {
			const shown = render(<Host shown />);
			await screen.findByRole("grid");
			await begin();
			await type(name);
			shown.rerender(<Host shown={false} />);
			await waitFor(() => expect(saved()).toBe("Porch"));
			expect(asks()).toBe(false);
		},
	);

	it.each(kinds)(
		"of a %s is kept and said when it cannot be saved then",
		async (_, name, begin, again, saved) => {
			const shown = render(<Host shown />);
			await screen.findByRole("grid");
			await begin();
			await type(name);
			act(() => api.online(false));
			shown.rerender(<Host shown={false} />);
			expect(await screen.findByText(/^Not saved: .*is kept/)).toBeTruthy();
			expect(asks()).toBe(true);
			shown.rerender(<Host shown />);
			await screen.findByRole("grid");
			await again();
			expect(input(name).value).toBe("Porch");
			expect(says()).toContain("Not saved yet.");
			await elsewhere();
			expect(api.called("change")).toEqual([]);
			await again();
			await userEvent.type(input(name), "{Enter}");
			await waitFor(() => expect(saved()).toBe("Porch"));
			expect(asks()).toBe(false);
		},
	);

	it.each([
		["column", "Name of the column", column],
		["view", "Name of the view", view],
	])("of a %s is kept by Close while offline", async (_, name, begin) => {
		await mount();
		await begin();
		await type(name);
		act(() => api.online(false));
		await press("Close");
		await waitFor(() =>
			expect(screen.queryByRole("textbox", { name })).toBeNull(),
		);
		expect(asks()).toBe(true);
		act(() => api.online(true));
		await begin();
		expect(input(name).value).toBe("Porch");
	});

	const end = () => screen.getByLabelText<HTMLInputElement>("End time");
	const typeEnd = () => {
		act(() => end().focus());
		fireEvent.change(end(), { target: { value: "18:00" } });
	};
	const savedEnd = () =>
		(api.entryList()[0]?.values[WHEN] as { end?: number } | undefined)?.end;

	it("of a date makes a reload ask", async () => {
		await mount();
		await userEvent.click(cell(WHEN));
		expect(asks()).toBe(false);
		typeEnd();
		expect(asks()).toBe(true);
	});

	it("of a date is kept when it cannot be saved, and only Enter or Save saves it then", async () => {
		const shown = render(<Host shown />);
		await screen.findByRole("grid");
		await userEvent.click(cell(WHEN));
		typeEnd();
		act(() => api.online(false));
		shown.rerender(<Host shown={false} />);
		expect(
			await screen.findByText(/^Not saved: When of Order tiles\..*is kept/),
		).toBeTruthy();
		act(() =>
			api.remote([
				{
					op: "entry.set",
					entry: first().id,
					column: WHEN,
					value: { time: true, start: at(14), end: at(16) },
				},
			]),
		);
		shown.rerender(<Host shown />);
		await screen.findByRole("grid");
		await userEvent.click(cell(WHEN));
		expect(end().value).toBe("18:00");
		expect(says()).toContain("Not saved yet.");
		// Into the field and out of it again saves nothing.
		act(() => end().focus());
		await elsewhere();
		expect(savedEnd()).toBe(at(16));
		expect(api.called("change")).toEqual([]);
		await userEvent.click(cell(WHEN));
		await press("Save");
		await waitFor(() => expect(savedEnd()).toBe(at(18)));
		expect(asks()).toBe(false);
	});

	it("of a filter value is said when the panel is left offline", async () => {
		await mount();
		await press("Filter");
		await press("Add a condition");
		await userEvent.type(input("Value"), "tiles");
		act(() => api.online(false));
		await elsewhere();
		expect(await screen.findByText(/^Not saved: .*“tiles”/)).toBeTruthy();
	});

	it("of a date is forgotten when the cell has no time any more", async () => {
		const shown = render(<Host shown />);
		await screen.findByRole("grid");
		await userEvent.click(cell(WHEN));
		typeEnd();
		act(() => api.online(false));
		shown.rerender(<Host shown={false} />);
		act(() =>
			api.remote([
				{
					op: "entry.set",
					entry: first().id,
					column: WHEN,
					value: { time: false, start: "2026-12-20" },
				},
			]),
		);
		shown.rerender(<Host shown />);
		await screen.findByRole("grid");
		await userEvent.click(cell(WHEN));
		expect(
			await screen.findByText(/no time any more.*What you typed is gone/),
		).toBeTruthy();
		expect(asks()).toBe(false);
	});

	it("of a filter value makes a reload ask, and is said when the page is left offline", async () => {
		const shown = render(<Host shown />);
		await screen.findByRole("grid");
		await press("Filter");
		await press("Add a condition");
		await userEvent.type(input("Value"), "tiles");
		expect(asks()).toBe(true);
		act(() => api.online(false));
		shown.rerender(<Host shown={false} />);
		expect(await screen.findByText(/^Not saved: .*“tiles”/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy text" })).toBeTruthy();
	});
});

describe("a name in a dialog", () => {
	it.each([
		[
			"of a new database",
			<NewDatabaseDialog
				folder={null}
				key="db"
				onClose={() => {}}
				onSubmit={async () => {}}
			/>,
		],
		[
			"for a kept version",
			<TitleDialog
				key="version"
				onClose={() => {}}
				onSubmit={async () => {}}
				submitLabel="Keep"
				title="Keep this version"
			/>,
		],
	])("%s makes a reload ask", async (_, dialog) => {
		render(dialog);
		expect(asks()).toBe(false);
		await userEvent.type(screen.getByRole("textbox"), "Spring");
		expect(asks()).toBe(true);
	});
});

describe("no way out of a time field loses what was typed", () => {
	const WHEN = "whenaaaaaaaa";
	const at = (hour: number) => new Date(2026, 11, 20, hour).getTime();
	const value = () =>
		api.entryList()[0]?.values[WHEN] as
			| { start: number; end?: number }
			| undefined;
	const end = () => screen.getByLabelText<HTMLInputElement>("End time");
	const start = () => screen.getByLabelText<HTMLInputElement>("Start time");
	const discardButton = () => screen.queryByRole("button", { name: "Discard" });
	/** Types into the field that has the keyboard after this. */
	const type = (field: HTMLInputElement, text: string) => {
		act(() => field.focus());
		fireEvent.change(field, { target: { value: text } });
	};
	const enter = (field: HTMLInputElement) =>
		fireEvent.keyDown(field, { key: "Enter" });
	const leaveField = () =>
		act(() => screen.getByRole("checkbox", { name: "With a time" }).focus());

	beforeEach(() => {
		entries[0] = {
			...(entries[0] as DbEntry),
			values: { [WHEN]: { time: true, start: at(9), end: at(10) } },
		};
		api = new FakeNotesDbApi(
			{ ...schema, columns: [{ id: WHEN, name: "When", type: "date" }] },
			entries,
		);
		notes.db = api;
	});
	const openEditor = async () => {
		await mount();
		await userEvent.click(cell(WHEN));
	};
	const stillThere = (text: string, reason: RegExp) => {
		expect(end().value).toBe(text);
		expect(escapeSays()).toMatch(reason);
		expect(discardButton()).not.toBeNull();
	};
	const BEFORE = /before the start/;

	it("keeps a refused time after Enter and leaving the field, by focus or Tab", async () => {
		await openEditor();
		type(end(), "08:00");
		enter(end());
		stillThere("08:00", BEFORE);
		leaveField();
		stillThere("08:00", BEFORE);
		act(() => end().focus());
		await userEvent.tab();
		stillThere("08:00", BEFORE);
		await elsewhere();
		stillThere("08:00", BEFORE);
		expect(api.called("change")).toEqual([]);
		await userEvent.click(discardButton() as HTMLElement);
		expect(value()).toMatchObject({ end: at(10) });
	});

	it("keeps it when another day is picked, with the reason", async () => {
		await openEditor();
		type(end(), "08:00");
		enter(end());
		await userEvent.click(
			screen.getByRole("button", { name: "20 December 2026" }),
		);
		stillThere("08:00", BEFORE);
	});

	it("keeps the panel open over a refused time", async () => {
		await mount();
		await userEvent.click(
			screen.getByRole("button", { name: "Open Order tiles" }),
		);
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		await userEvent.click(
			panel.querySelector(`[data-field="${WHEN}"]`) as HTMLElement,
		);
		type(end(), "08:00");
		enter(end());
		leaveField();
		await userEvent.click(
			within(panel).getByRole("button", { name: "Close", hidden: true }),
		);
		stillThere("08:00", BEFORE);
	});

	it.each([
		["Start time", start],
		["End time", end],
	])("says why a cleared %s is not taken", async (_, field) => {
		await openEditor();
		type(field(), "");
		enter(field());
		leaveField();
		expect(field().value).toBe("");
		expect(escapeSays()).toMatch(/Type a time/);
		expect(discardButton()).not.toBeNull();
		await elsewhere();
		expect(field().value).toBe("");
		expect(api.called("change")).toEqual([]);
	});

	it.each([
		["Enter", () => enter(end())],
		["leaving the field", leaveField],
	])("keeps a time that cannot be saved offline, after %s", async (_, go) => {
		await openEditor();
		type(end(), "18:00");
		act(() => api.online(false));
		go();
		leaveField();
		expect(end().value).toBe("18:00");
		expect(discardButton()).not.toBeNull();
		expect(document.querySelector(".db-pop")?.textContent).toMatch(
			/offline|cannot be saved/i,
		);
		expect(api.called("change")).toEqual([]);
	});

	it("keeps a time that neod refuses, with what neod said", async () => {
		await openEditor();
		api.failNext.set("change", new Error("This entry is full."));
		type(end(), "18:00");
		enter(end());
		await waitFor(() => stillThere("18:00", /This entry is full/));
		leaveField();
		// Tried again on leaving, and this time taken.
		await waitFor(() => expect(value()).toMatchObject({ end: at(18) }));
	});

	it("keeps a time that neod refuses after the editor is gone", async () => {
		await openEditor();
		api.failNext.set("change", new Error("This entry is full."));
		let answer = () => {};
		api.holding = new Promise<void>((resolve) => {
			answer = resolve;
		});
		type(end(), "18:00");
		await elsewhere();
		await waitFor(() => expect(screen.queryByLabelText("End time")).toBeNull());
		answer();
		expect(
			await screen.findByText(/^Not saved: When of Order tiles\..*is full/),
		).toBeTruthy();
		await userEvent.click(cell(WHEN));
		expect(end().value).toBe("18:00");
		expect(discardButton()).not.toBeNull();
	});

	it("says it when another window takes the end away under a typed one", async () => {
		await openEditor();
		type(end(), "08:00");
		enter(end());
		act(() =>
			api.remote([
				{
					op: "entry.set",
					entry: first().id,
					column: WHEN,
					value: { time: true, start: at(9) },
				},
			]),
		);
		expect(
			await screen.findByText(/no end any more.*What you typed is gone/),
		).toBeTruthy();
		expect(escapeSays()).toBeUndefined();
	});
});
