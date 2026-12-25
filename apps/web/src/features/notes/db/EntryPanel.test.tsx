import type { DbEntry, DbSchema, NoteNode } from "@neo/shared";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import * as Y from "yjs";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { installEditorDom } from "../editor/test-dom";
import { FakeNotesServer } from "../editor/test-socket";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";

const COST = "costaaaaaaaa";
const PAID = "paidaaaaaaaa";
const LINK = "linkaaaaaaaa";

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: COST, name: "Cost", type: "number" },
		{ id: PAID, name: "Paid", type: "checkbox" },
		{ id: LINK, name: "Link", type: "link" },
	],
	views: [{ id: "viewaaaaaaaa", name: "Table", kind: "table", hidden: [LINK] }],
	roles: {},
};

let api: FakeNotesDbApi;
let server: FakeNotesServer;
let entries: DbEntry[];
let treeReads: number;

async function mount(
	options: {
		readOnly?: boolean;
		trashed?: ReadonlySet<string>;
		page?: string;
		linked?: { pageId: string; title: string };
		onLinkedClose?: () => void;
	} = {},
) {
	entries = [
		fakeEntry("Order tiles", { [COST]: 420 }, "1"),
		fakeEntry("Fix the tap", {}, "2"),
	];
	if (options.page)
		entries[0] = { ...(entries[0] as DbEntry), pageId: options.page };
	api = new FakeNotesDbApi(schema, entries);
	const notes = new FakeNotesApi();
	notes.db = api;
	const pages: NoteNode[] = [];
	const view = render(
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage
					createSocket={server.createSocket}
					id={DB_ID}
					linked={options.linked}
					name="House jobs"
					onLinkedClose={options.onLinkedClose}
					onTreeChanged={() => treeReads++}
					pages={pages}
					readOnly={options.readOnly ?? false}
					trashedPages={options.trashed}
				/>
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await screen.findByRole("grid");
	return view;
}

const first = () => entries[0] as DbEntry;
const stored = (id = first().id) => api.state.entries.get(id) as DbEntry;
const panel = () => screen.getByRole("dialog", { name: "Entry in House jobs" });
const noPanel = () =>
	screen.queryByRole("dialog", { name: "Entry in House jobs" });
const openButton = (title: string) =>
	screen.getByRole("button", { name: `Open ${title}` });
const titleCell = (title: string) =>
	openButton(title).closest("td") as HTMLElement;
const inPanel = (name: string | RegExp) =>
	within(panel()).getByRole("button", { name });
const box = () => within(panel()).queryByRole("textbox", { name: "Page text" });
const serverText = () =>
	String(server.doc.get("content", Y.XmlText).toString());

async function openFirst() {
	await userEvent.click(openButton("Order tiles"));
	await screen.findByRole("dialog", { name: "Entry in House jobs" });
}

beforeEach(() => {
	mockViewport(true);
	installEditorDom();
	localStorage.clear();
	server = new FakeNotesServer();
	treeReads = 0;
});

describe("the panel of an entry", () => {
	it("shows the title and every column, hidden ones too, without faults", async () => {
		await mount();
		await openFirst();
		expect(inPanel("Name: Order tiles")).toBeTruthy();
		expect(inPanel("Cost 420")).toBeTruthy();
		expect(inPanel("Link Empty")).toBeTruthy();
		expect(
			within(panel()).getByRole("checkbox", { name: "Paid" }),
		).toBeTruthy();
		expect(document.activeElement).toBe(inPanel("Name: Order tiles"));
		const result = await axe(panel(), {
			rules: { "color-contrast": { enabled: false } },
		});
		expect(result.violations).toEqual([]);
	});

	it("edits with the editors of the table, and Escape closes the innermost", async () => {
		await mount();
		await openFirst();
		await userEvent.click(inPanel("Cost 420"));
		const input = await screen.findByRole("textbox", {
			name: "Cost of Order tiles",
		});
		await userEvent.clear(input);
		await userEvent.type(input, "99{Enter}");
		await waitFor(() => expect(stored().values[COST]).toBe(99));
		await waitFor(() =>
			expect(document.activeElement).toBe(inPanel("Cost 99")),
		);
		await userEvent.click(inPanel("Cost 99"));
		await screen.findByRole("textbox", { name: "Cost of Order tiles" });
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(
				screen.queryByRole("textbox", { name: "Cost of Order tiles" }),
			).toBeNull(),
		);
		expect(noPanel()).toBeTruthy();
		await userEvent.click(
			within(panel()).getByRole("checkbox", { name: "Paid" }),
		);
		await waitFor(() => expect(stored().values[PAID]).toBe(true));
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(noPanel()).toBeNull());
	});

	it("opens from the focused row with Shift+Enter and gives the focus back", async () => {
		await mount();
		titleCell("Order tiles").focus();
		await userEvent.keyboard("{ArrowRight}");
		const cell = document.activeElement as HTMLElement;
		await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
		await screen.findByRole("dialog", { name: "Entry in House jobs" });
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(document.activeElement).toBe(cell));
		expect(noPanel()).toBeNull();
	});

	it("opens with a tap on the name on the phone", async () => {
		mockViewport(false);
		await mount();
		await userEvent.click(titleCell("Order tiles"));
		expect(
			await screen.findByRole("dialog", { name: "Entry in House jobs" }),
		).toBeTruthy();
		expect(
			screen.queryByRole("textbox", { name: "Name of Order tiles" }),
		).toBeNull();
	});

	it("goes to the next and the previous entry", async () => {
		await mount();
		await openFirst();
		expect((inPanel("Previous entry") as HTMLButtonElement).disabled).toBe(
			true,
		);
		await userEvent.click(inPanel("Next entry"));
		expect(inPanel("Name: Fix the tap")).toBeTruthy();
		expect((inPanel("Next entry") as HTMLButtonElement).disabled).toBe(true);
		await userEvent.click(inPanel("Previous entry"));
		expect(inPanel("Name: Order tiles")).toBeTruthy();
	});

	it("can take the whole width, and closes with its button", async () => {
		await mount();
		await openFirst();
		await userEvent.click(inPanel("Open as full page"));
		expect(panel().className).toContain("is-wide");
		await userEvent.click(inPanel("Close"));
		await waitFor(() => expect(noPanel()).toBeNull());
		await waitFor(() =>
			expect(document.activeElement).toBe(titleCell("Order tiles")),
		);
	});

	it("deletes the entry, and Undo brings it back", async () => {
		await mount();
		await openFirst();
		await userEvent.click(inPanel("Delete entry"));
		await waitFor(() => expect(stored().deletedAt).not.toBeNull());
		expect(noPanel()).toBeNull();
		await waitFor(() =>
			expect(document.activeElement).toBe(titleCell("Fix the tap")),
		);
		await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
		await waitFor(() => expect(stored().deletedAt).toBeNull());
	});

	it("says so when the entry is deleted elsewhere, and brings it back", async () => {
		await mount();
		await openFirst();
		api.remote([{ op: "entry.delete", entry: first().id, at: 5 }]);
		await within(panel()).findByText("This entry was deleted meanwhile.");
		expect(within(panel()).queryByRole("button", { name: /^Cost/ })).toBeNull();
		expect(box()).toBeNull();
		await userEvent.click(inPanel("Bring it back"));
		await waitFor(() => expect(stored().deletedAt).toBeNull());
		await waitFor(() => expect(inPanel("Cost 420")).toBeTruthy());
	});

	it("changes nothing for who may only look", async () => {
		await mount({ readOnly: true });
		await openFirst();
		expect(within(panel()).queryByRole("button", { name: /Cost/ })).toBeNull();
		expect(
			within(panel()).queryByRole("button", { name: "Delete entry" }),
		).toBeNull();
		expect(box()).toBeNull();
	});
});

describe("the page of an entry", () => {
	it("is not made by looking", async () => {
		await mount();
		await openFirst();
		expect(box()).toBeTruthy();
		await userEvent.click(inPanel("Next entry"));
		await userEvent.click(inPanel("Close"));
		expect(api.called("openPage")).toEqual([]);
	});

	it("is made with the first character, and every character lands in it", async () => {
		await mount();
		await openFirst();
		await userEvent.type(box() as HTMLElement, "Measure the roof first");
		await waitFor(() =>
			expect(serverText()).toContain("Measure the roof first"),
		);
		await waitFor(() => expect(box()).toBeNull());
		expect(api.called("openPage")).toEqual([
			{ id: DB_ID, entryId: first().id },
		]);
		expect(stored().pageId).not.toBeNull();
		expect(server.sockets[0]?.url).toContain(stored().pageId as string);
		expect(treeReads).toBeGreaterThan(0);
		// once the server has said it holds the text
		await waitFor(() => expect(localStorage.length).toBe(0), {
			timeout: 4_000,
		});
	});

	it("keeps the text while the page is being made, also when the panel closes", async () => {
		await mount();
		server.reachable = false;
		await openFirst();
		await userEvent.type(box() as HTMLElement, "Slow line");
		await waitFor(() => expect(server.sockets.length).toBeGreaterThan(0));
		await userEvent.click(inPanel("Close"));
		expect(noPanel()).toBeNull();
		server.reachable = true;
		server.dropAll();
		await waitFor(() => expect(serverText()).toContain("Slow line"), {
			timeout: 4_000,
		});
		await waitFor(() => expect(localStorage.length).toBe(0));
	});

	it("says when it could not be made, keeps the text and tries again", async () => {
		await mount();
		await openFirst();
		api.failNext.set("openPage", new Error("The disk is full."));
		await userEvent.type(box() as HTMLElement, "Keep me");
		await within(panel()).findByText("The page could not be made");
		expect((box() as HTMLTextAreaElement).value).toBe("Keep me");
		expect(api.called("openPage")).toHaveLength(1);
		// Closed and opened again, it is still there.
		await userEvent.click(inPanel("Close"));
		await openFirst();
		expect((box() as HTMLTextAreaElement).value).toBe("Keep me");
		await userEvent.click(inPanel("Try again"));
		await waitFor(() => expect(serverText()).toContain("Keep me"));
	});

	it("shows the editor for a page that is there, without asking for one", async () => {
		await mount({ page: "pageaaaaaaa1" });
		await openFirst();
		await within(panel()).findByRole("textbox", { name: "Note text" });
		expect(box()).toBeNull();
		expect(api.called("openPage")).toEqual([]);
	});

	it("brings a page back from the trash only when asked", async () => {
		await mount({
			page: "pageaaaaaaa1",
			trashed: new Set(["pageaaaaaaa1"]),
		});
		await openFirst();
		within(panel()).getByText("The page of this entry is in the trash.");
		expect(api.called("openPage")).toEqual([]);
		await userEvent.click(inPanel("Bring it back"));
		await waitFor(() => expect(api.called("openPage")).toHaveLength(1));
		expect(treeReads).toBeGreaterThan(0);
	});
});

describe("the title of an entry", () => {
	it("is changed in the panel, and the list of pages is read again", async () => {
		await mount();
		await openFirst();
		await userEvent.click(inPanel("Name: Order tiles"));
		const input = await screen.findByRole("textbox", {
			name: "Name of Order tiles",
		});
		await userEvent.clear(input);
		await userEvent.type(input, "Order slates{Enter}");
		await waitFor(() => expect(stored().title).toBe("Order slates"));
		await waitFor(() => expect(treeReads).toBeGreaterThan(0));
		expect(inPanel("Name: Order slates")).toBeTruthy();
	});

	it("follows a new name of its page", async () => {
		await mount();
		await openFirst();
		api.remote([
			{ op: "entry.set", entry: first().id, column: "title", value: "Renamed" },
		]);
		await waitFor(() => expect(inPanel("Name: Renamed")).toBeTruthy());
	});
});

describe("an address that names an entry's page", () => {
	it("opens the entry, and tells when it is closed", async () => {
		const closed = vi.fn();
		await mount({
			page: "pageaaaaaaa1",
			linked: { pageId: "pageaaaaaaa1", title: "Order tiles" },
			onLinkedClose: closed,
		});
		await screen.findByRole("button", { name: "Name: Order tiles" });
		await userEvent.click(inPanel("Close"));
		expect(closed).toHaveBeenCalledTimes(1);
		expect(noPanel()).toBeNull();
	});

	it("says in plain words when the entry is gone", async () => {
		await mount({ linked: { pageId: "pageaaaaaaa9", title: "Old" } });
		await screen.findByText("This entry was deleted or no longer exists.");
	});
});
