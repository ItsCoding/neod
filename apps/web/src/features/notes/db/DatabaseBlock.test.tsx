// The block "Database" inside a note: the real editor kit over a fake database.
import type { DbSchema, NoteNode } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Value } from "platejs";
import type { PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { insertDatabaseBlock } from "../editor/database-element";
import { LocalNoteEditor } from "../editor/Editor";
import { askForDatabase } from "../editor/plugins/database-kit";
import { installEditorDom } from "../editor/test-dom";
import { withoutOwnIds } from "../editor/test-ids";
import { insertBlock, setBlockType } from "../editor/transforms";
import { FakeNotesApi, makeNote } from "../fake-api";
import { NotesApiContext } from "../queries";
import { NotesBlockContext } from "./block-host";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";
import { forgetAllTyped } from "./kept";

const AREA = "areaaaaaaaaa";
const GARDEN = "gardenaaaaaa";
const HOUSE = "houseaaaaaaa";
const TABLE = "tableaaaaaaa";
const ALL = "allaaaaaaaaa";

const schema = (): DbSchema => ({
	titleName: "Name",
	columns: [
		{
			id: AREA,
			name: "Area",
			type: "choice",
			options: [
				{ id: GARDEN, name: "Garden", colour: "green" },
				{ id: HOUSE, name: "House", colour: "blue" },
			],
		},
	],
	views: [
		{ id: TABLE, name: "Table", kind: "table" },
		{ id: ALL, name: "Everything", kind: "table" },
	],
	roles: {},
});

const onlyGarden = {
	match: "all",
	conditions: [{ column: AREA, op: "is", value: GARDEN }],
};

const block = (more: object = {}) => ({
	type: "database",
	neoVoid: true,
	databaseId: DB_ID,
	viewId: TABLE,
	children: [{ text: "" }],
	...more,
});
const paragraph = (text: string) => ({ type: "p", children: [{ text }] });

/** Elements that come near the screen when told. */
let observed: { element: Element; show(): void }[] = [];
let showAll = true;

function installObserver() {
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(private readonly tell: IntersectionObserverCallback) {}
			observe(element: Element) {
				const show = () =>
					this.tell(
						[{ isIntersecting: true, target: element } as never],
						this as never,
					);
				observed.push({ element, show });
				if (showAll) queueMicrotask(show);
			}
			unobserve() {}
			disconnect() {}
			takeRecords() {
				return [];
			}
		},
	);
}

let api: FakeNotesApi;
let db: FakeNotesDbApi;
let editor: PlateEditor;
const opened: string[] = [];

const database = (more: Partial<NoteNode> = {}) =>
	makeNote("jobs", {
		id: DB_ID,
		title: "House jobs",
		database: true,
		...more,
	});

async function mount(
	value: unknown[] = [block(), paragraph("after")],
	{
		nodes = [database()],
		readOnly = false,
		noteId,
	}: { nodes?: NoteNode[]; readOnly?: boolean; noteId?: string } = {},
) {
	db = new FakeNotesDbApi(schema(), [
		fakeEntry("Prune the tree", { [AREA]: GARDEN }, "1"),
		fakeEntry("Paint the hall", { [AREA]: HOUSE }, "2"),
	]);
	api = new FakeNotesApi(nodes);
	api.db = db;
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<NotesApiContext.Provider value={api}>
					<NotesBlockContext.Provider
						value={{ open: (id) => opened.push(id), readOnly }}
					>
						<LocalNoteEditor
							env={{ noteId: noteId ?? null }}
							onReady={(e) => {
								editor = e;
							}}
							value={value as Value}
						/>
					</NotesBlockContext.Provider>
				</NotesApiContext.Provider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	await waitFor(() => expect(editor).toBeTruthy());
}

// The pages here are stored without ids of blocks: those the editor gives them in memory are left out.
const stored = () =>
	withoutOwnIds(
		JSON.parse(JSON.stringify(editor.children)),
		editor.children.map(() => ({})),
	) as unknown as Value;
const blocks = () => stored().filter((n) => n.type === "database");
const grid = () => screen.findByRole("grid", { name: "House jobs" });
const rows = async () =>
	within(await grid())
		.queryAllByRole("button", { name: /^Open / })
		.map((b) => b.getAttribute("aria-label")?.slice(5));

beforeEach(() => {
	installEditorDom();
	installObserver();
	// As a browser has it: nothing inside `contenteditable="false"` can be edited, whatever is around it.
	Object.defineProperty(HTMLElement.prototype, "isContentEditable", {
		configurable: true,
		get() {
			return (
				this.closest("[contenteditable]")?.getAttribute("contenteditable") ===
				"true"
			);
		},
	});
	mockViewport(true);
	observed = [];
	showAll = true;
	opened.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

describe("the database block in a note", () => {
	it("shows the name, the views and the table, and opens the database", async () => {
		await mount();
		expect(await rows()).toEqual(["Prune the tree", "Paint the hall"]);
		expect(screen.getByRole("tab", { name: "Everything" })).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "House jobs" }));
		expect(opened).toEqual([DB_ID]);
		// Looking changes nothing of the page.
		expect(blocks()).toEqual([block()]);
	});

	it("keeps the view that is picked in the page", async () => {
		await mount();
		await grid();
		await userEvent.click(screen.getByRole("tab", { name: "Everything" }));
		await waitFor(() => expect(blocks()).toEqual([block({ viewId: ALL })]));
		expect(db.commands()).toEqual([]);
	});

	it("filters only here, and a new entry takes the filter on", async () => {
		await mount([block({ extra: onlyGarden }), paragraph("")]);
		await waitFor(async () => expect(await rows()).toEqual(["Prune the tree"]));
		expect(
			screen.getByRole("button", { name: /^Only here: Area is Garden/ }),
		).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "+ New entry" }));
		await waitFor(() =>
			expect(db.commands()[0]).toMatchObject({
				op: "entry.add",
				entry: { values: { [AREA]: GARDEN } },
			}),
		);
		await userEvent.keyboard("{Escape}");
		await userEvent.click(
			screen.getByRole("button", { name: "Show everything here" }),
		);
		await waitFor(() => expect(blocks()).toEqual([block()]));
		await waitFor(async () => expect(await rows()).toContain("Paint the hall"));
		// The database's own views are as they were.
		expect(db.commands().filter((c) => c.op === "view.change")).toEqual([]);
	});

	it("leaves a filter it cannot read as it is", async () => {
		const later = { match: "some", conditions: [] };
		await mount([block({ extra: later }), paragraph("")]);
		expect((await rows()).length).toBe(2);
		expect(screen.getByText(/needs a newer neod/)).toBeTruthy();
		expect(blocks()).toEqual([block({ extra: later })]);
	});

	it("shows a change made in one block in the other", async () => {
		await mount([block(), block({ viewId: ALL }), paragraph("")]);
		await waitFor(() => expect(screen.getAllByRole("grid")).toHaveLength(2));
		act(() => db.remote([{ op: "entry.add", entry: newEntry("Sweep") }]));
		await waitFor(() =>
			expect(
				screen.getAllByRole("button", { name: "Open Sweep" }),
			).toHaveLength(2),
		);
	});

	it("says so for a database in the trash, and can bring it back", async () => {
		await mount(undefined, { nodes: [database({ trashedAt: 5 })] });
		expect(
			await screen.findByText("“House jobs” is in the trash"),
		).toBeTruthy();
		expect(screen.queryByRole("grid")).toBeNull();
		await userEvent.click(
			screen.getByRole("button", { name: "Bring it back" }),
		);
		expect(await grid()).toBeTruthy();
	});

	it("does not offer to bring it back where nothing may change", async () => {
		await mount(undefined, {
			nodes: [database({ trashedAt: 5 })],
			readOnly: true,
		});
		await screen.findByText("“House jobs” is in the trash");
		expect(screen.queryByRole("button", { name: "Bring it back" })).toBeNull();
	});

	it("says so for a database that was deleted for good", async () => {
		await mount(undefined, { nodes: [] });
		expect(
			await screen.findByText("This database is not there any more"),
		).toBeTruthy();
		expect(db.called("get")).toEqual([]);
	});

	it("says so when it cannot be read", async () => {
		await mount([paragraph("x")]);
		db.failNext.set("get", new Error("neod did not answer"));
		act(() => insertDatabaseBlock(editor, [0], DB_ID, TABLE));
		expect(
			await screen.findByText("This database cannot be read"),
		).toBeTruthy();
	});

	it("changes nothing where Notes can only be read", async () => {
		await mount(undefined, { readOnly: true });
		await grid();
		expect(screen.queryByRole("button", { name: "+ New entry" })).toBeNull();
		await userEvent.click(screen.getByRole("tab", { name: "Everything" }));
		expect(blocks()).toEqual([block()]);
	});

	it("is removed alone: the database stays", async () => {
		await mount();
		await grid();
		await userEvent.click(
			screen.getByRole("button", { name: "Block menu of House jobs" }),
		);
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Remove this block" }),
		);
		expect(blocks()).toEqual([]);
		expect(db.commands()).toEqual([]);
		expect(api.calls.filter((c) => c.name === "trash")).toEqual([]);
	});

	it("keeps keys typed in the table from the editor", async () => {
		await mount([paragraph("text"), block(), paragraph("after")]);
		await grid();
		act(() => editor.tf.select(editor.api.end([0]) as never));
		const before = stored();
		await userEvent.click(screen.getByRole("button", { name: "+ New entry" }));
		const input = await screen.findByRole("textbox", { name: /Name/ });
		await userEvent.clear(input);
		await userEvent.type(input, "# Sweep /{Enter}");
		expect(stored()).toEqual(before);
		await waitFor(() =>
			expect(db.commands().at(-1)).toMatchObject({ value: "# Sweep /" }),
		);
	});

	it("undoes the database's change with Ctrl+Z in a cell, not the text's", async () => {
		await mount([paragraph("text"), block(), paragraph("after")]);
		await grid();
		act(() => {
			editor.tf.select(editor.api.end([0]) as never);
			editor.tf.insertText(" typed");
		});
		const cell = screen
			.getByRole("button", { name: "Open Prune the tree" })
			.closest("td") as HTMLElement;
		const column = cell.nextElementSibling as HTMLElement;
		column.focus();
		await userEvent.keyboard("{Delete}");
		await waitFor(() => expect(db.commands()).toHaveLength(1));
		await userEvent.keyboard("{Control>}z{/Control}");
		await waitFor(() => expect(db.called("change")).toHaveLength(2));
		expect(db.called<{ undo?: boolean }>("change")[1]?.undo).toBe(true);
		expect(JSON.stringify(stored())).toContain("text typed");
	});

	it("does not save a value kept from earlier by leaving its field", async () => {
		await mount();
		const id = db.entryList()[0]?.id as string;
		const title = () => db.entryList()[0]?.title;
		await grid();
		const cell = () =>
			document.querySelector<HTMLElement>(
				`[data-cell="${id}:title"]`,
			) as HTMLElement;
		await userEvent.click(cell());
		await userEvent.type(
			screen.getByRole("textbox", { name: "Name of Prune the tree" }),
			" now",
		);
		act(() => db.online(false));
		await userEvent.click(document.body);
		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		act(() => db.online(true));
		act(() =>
			db.remote([
				{ op: "entry.set", entry: id, column: "title", value: "Prune it" },
			]),
		);
		await waitFor(() => expect(cell().textContent).toContain("Prune it"));
		await userEvent.click(cell());
		const field = screen.getByRole<HTMLInputElement>("textbox", {
			name: "Name of Prune it",
		});
		expect(field.value).toBe("Prune the tree now");
		await userEvent.click(document.body);
		await waitFor(() =>
			expect(
				screen.queryByRole("textbox", { name: "Name of Prune it" }),
			).toBeNull(),
		);
		expect(title()).toBe("Prune it");
		expect(db.called("change")).toEqual([]);
		forgetAllTyped();
	});

	it("selects the block on Escape, and arrows leave it", async () => {
		await mount([
			paragraph("text"),
			block({ id: "block00001" }),
			paragraph("after"),
		]);
		await grid();
		const cell = screen
			.getByRole("button", { name: "Open Paint the hall" })
			.closest("td") as HTMLElement;
		cell.focus();
		await userEvent.keyboard("{ArrowDown}");
		await waitFor(() => expect(editor.selection?.anchor.path[0]).toBe(2));
		// Leaving the block gives the text the keyboard once more, a moment later.
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("textbox", { name: "Note text" }),
			),
		);
		cell.focus();
		await userEvent.keyboard("{Escape}");
		const { BlockSelectionPlugin } = await import("@platejs/selection/react");
		await waitFor(() =>
			expect([
				...(editor.getOption(BlockSelectionPlugin, "selectedIds") ?? []),
			]).toEqual([editor.children[1]?.id]),
		);
	});

	it("goes into a calendar on Enter, leaves it with the arrows and selects it with Escape", async () => {
		await mount([
			paragraph("text"),
			block({ id: "block00001" }),
			paragraph("after"),
		]);
		await grid();
		act(() =>
			db.remote([
				{
					op: "column.add",
					column: { id: "due000000001", name: "Due", type: "date" },
				},
				{
					op: "view.change",
					view: TABLE,
					patch: { kind: "calendar", dateBy: "due000000001" },
				},
			]),
		);
		const text = screen.getByRole("textbox", { name: "Note text" });
		await waitFor(() =>
			expect(document.querySelector("[data-cal-day]")).toBeTruthy(),
		);
		const day = () =>
			document.querySelector<HTMLElement>(
				'[data-cal-day][tabindex="0"]',
			) as HTMLElement;
		const { BlockSelectionPlugin } = await import("@platejs/selection/react");
		const selected = () => [
			...(editor.getOption(BlockSelectionPlugin, "selectedIds") ?? []),
		];
		const enter = async () => {
			act(() => text.focus());
			act(() => editor.tf.select({ path: [1, 0], offset: 0 }));
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(document.activeElement).toBe(day()));
		};
		await enter();
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(selected()).toEqual([editor.children[1]?.id]),
		);
		await enter();
		// Down, week by week, and past the last one out of the block.
		for (let i = 0; i < 6; i++) {
			if (document.activeElement === text) break;
			await userEvent.keyboard("{ArrowDown}");
		}
		await waitFor(() => expect(editor.selection?.anchor.path[0]).toBe(2));
	});

	it("goes into a board on Enter, leaves it with the arrows and selects it with Escape", async () => {
		await mount([
			paragraph("text"),
			block({ id: "block00001" }),
			paragraph("after"),
		]);
		await grid();
		act(() =>
			db.remote([
				{
					op: "view.change",
					view: TABLE,
					patch: { kind: "board", groupBy: AREA },
				},
			]),
		);
		const card = await screen.findByRole("button", {
			name: "Open Prune the tree",
		});
		const text = screen.getByRole("textbox", { name: "Note text" });
		const enter = async () => {
			act(() => text.focus());
			act(() => editor.tf.select({ path: [1, 0], offset: 0 }));
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(document.activeElement).toBe(card));
		};
		// The only card of its group: up and down both leave the block.
		for (const [key, line] of [
			["ArrowDown", 2],
			["ArrowUp", 0],
		] as const) {
			await enter();
			await userEvent.keyboard(`{${key}}`);
			await waitFor(() => expect(editor.selection?.anchor.path[0]).toBe(line));
		}
		await enter();
		await userEvent.keyboard("{Escape}");
		const { BlockSelectionPlugin } = await import("@platejs/selection/react");
		await waitFor(() =>
			expect([
				...(editor.getOption(BlockSelectionPlugin, "selectedIds") ?? []),
			]).toEqual([editor.children[1]?.id]),
		);
	});

	it("is passed with arrow up and down, which the browser cannot do itself", async () => {
		await mount([paragraph("before"), block(), paragraph("after")]);
		await grid();
		screen.getByRole("textbox", { name: "Note text" }).focus();
		for (const [key, line] of [
			["ArrowDown", 2],
			["ArrowUp", 0],
		] as const) {
			act(() => editor.tf.select({ path: [1, 0], offset: 0 }));
			await userEvent.keyboard(`{${key}}`);
			await waitFor(() => expect(editor.selection?.anchor.path[0]).toBe(line));
		}
	});

	it("keeps the browser's undo in a cell away from the text", async () => {
		await mount();
		await grid();
		const text = screen.getByRole("textbox", { name: "Note text" });
		const undo = () => {
			const event = new InputEvent("beforeinput", {
				inputType: "historyUndo",
				bubbles: true,
				cancelable: true,
			});
			text.dispatchEvent(event);
			return event.defaultPrevented;
		};
		// The browser hands the page's text an "undo" while the cursor is in the table.
		(await grid()).querySelector<HTMLElement>("[tabindex='0']")?.focus();
		expect(undo()).toBe(true);
		expect(stored()[0]).toEqual(block());
	});

	it("loads only the blocks near the screen", async () => {
		showAll = false;
		await mount([...Array.from({ length: 20 }, () => block()), paragraph("")]);
		await waitFor(() => expect(observed.length).toBeGreaterThanOrEqual(20));
		expect(db.called("get")).toEqual([]);
		const last = observed.filter(
			(o) => o.element.isConnected && o.element.classList.contains("db-block"),
		);
		act(() => last[0]?.show());
		await grid();
		expect(db.called("get")).toHaveLength(1);
	});
});

describe("putting the block into a page", () => {
	const texts = () => stored().map((n) => n.type as string);

	it("takes the place of an empty line, else goes after the line", async () => {
		await mount([paragraph("one"), paragraph(""), paragraph("end")]);
		act(() => insertDatabaseBlock(editor, [1], DB_ID, TABLE));
		expect(texts()).toEqual(["p", "database", "p"]);
		expect(blocks()[0]).toMatchObject(block());
		expect(editor.selection?.anchor.path[0]).toBe(2);
		act(() => insertDatabaseBlock(editor, [0], DB_ID, TABLE));
		expect(texts()).toEqual(["p", "database", "database", "p"]);
	});

	it("is not removed as an empty block, nor turned into another", async () => {
		await mount([block(), paragraph("end")]);
		act(() => {
			editor.tf.select(editor.api.start([0]) as never);
			insertBlock(editor, "h1");
		});
		expect(texts().slice(0, 2)).toEqual(["database", "h1"]);
		act(() => setBlockType(editor, "h2", { at: [0] }));
		act(() => {
			editor.tf.select(editor.api.start([0]) as never);
			editor.tf.toggleBlock("h2");
		});
		expect(texts()[0]).toBe("database");
	});

	it("is copied, pasted and duplicated with all it says", async () => {
		const whole = block({ extra: onlyGarden });
		await mount([paragraph("one"), whole, paragraph("end")]);
		act(() => {
			const data = new Map<string, string>();
			const transfer = {
				getData: (type: string) => data.get(type) ?? "",
				setData: (type: string, value: string) => data.set(type, value),
				types: [] as string[],
				files: [] as never,
			} as unknown as DataTransfer;
			editor.tf.select({
				anchor: editor.api.start([0]) as never,
				focus: editor.api.end([2]) as never,
			});
			(
				editor as unknown as { setFragmentData(d: DataTransfer): void }
			).setFragmentData(transfer);
			editor.tf.select(editor.api.end([2]) as never);
			editor.tf.insertData(transfer);
		});
		expect(blocks()).toHaveLength(2);
		for (const found of blocks()) expect(found).toMatchObject(whole);
		act(() =>
			editor.tf.duplicateNodes({ nodes: [editor.api.node([1]) as never] }),
		);
		expect(blocks()).toHaveLength(3);
		for (const found of blocks()) expect(found).toMatchObject(whole);
	});

	it("asks which database to show, and finds it by name", async () => {
		await mount([paragraph("")], {
			nodes: [
				database(),
				makeNote("reading", { title: "Reading list", database: true }),
				makeNote("old", { title: "Old list", database: true, trashedAt: 2 }),
			],
		});
		act(() => {
			editor.tf.select(editor.api.start([0]) as never);
			askForDatabase(editor, "choose");
		});
		const dialog = await screen.findByRole("dialog", {
			name: "Show a database",
		});
		await within(dialog).findByRole("button", { name: /House jobs/ });
		expect(within(dialog).queryByText("Old list")).toBeNull();
		await userEvent.type(
			within(dialog).getByRole("searchbox", { name: "Search databases" }),
			"hou",
		);
		expect(within(dialog).queryByText("Reading list")).toBeNull();
		await userEvent.click(
			within(dialog).getByRole("button", { name: /House jobs/ }),
		);
		await waitFor(() =>
			expect(blocks()).toEqual([expect.objectContaining(block())]),
		);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("makes a new database beside the note", async () => {
		await mount([paragraph("")], {
			nodes: [
				makeNote("home", { kind: "folder", title: "Home" }),
				makeNote("plan", { title: "Plan", parentId: "home00000000" }),
			],
			noteId: "plan00000000",
		});
		act(() => {
			editor.tf.select(editor.api.start([0]) as never);
			askForDatabase(editor, "new");
		});
		const dialog = await screen.findByRole("dialog", { name: "New database" });
		await userEvent.type(
			within(dialog).getByRole("textbox", { name: "Name" }),
			"Seeds",
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: /Empty table/ }),
		);
		await waitFor(() => expect(blocks()).toHaveLength(1));
		expect(db.called("create")).toEqual([
			{ parentId: "home00000000", title: "Seeds", template: "empty" },
		]);
		expect(blocks()[0]?.databaseId).toBe(DB_ID);
		expect(blocks()[0]?.viewId).toBe(db.schema.views[0]?.id);
	});
});

const newEntry = (title: string) => ({
	...fakeEntry(title, {}, "3"),
});
