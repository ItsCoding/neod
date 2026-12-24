// The database page when things are not normal: no connection, view only, a change from elsewhere under one's hands,
// and text of an entry's page that could not be sent yet.
import type { DbEntry, DbSchema } from "@neo/shared";
import {
	act,
	cleanup as cleanupNow,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { installEditorDom } from "../editor/test-dom";
import { FakeNotesServer } from "../editor/test-socket";
import { FakeNotesApi } from "../fake-api";
import type * as Lazy from "../NoteEditorLazy";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";

/** The editors of entry pages, as they become ready: jsdom cannot type into a rich text by keys. */
const made = vi.hoisted(() => ({ editors: [] as PlateEditor[] }));
vi.mock("../NoteEditorLazy", async (original) => {
	const real = await original<typeof Lazy>();
	return {
		...real,
		LazyNoteEditor: (props: Lazy.LazyNoteEditorProps) => (
			<real.LazyNoteEditor
				{...props}
				onEditorReady={(editor, keep) => {
					made.editors.push(editor);
					props.onEditorReady?.(editor, keep);
				}}
			/>
		),
	};
});

const COST = "costaaaaaaaa";
const PAID = "paidaaaaaaaa";
const WHEN = "whenaaaaaaaa";

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: COST, name: "Cost", type: "number" },
		{ id: PAID, name: "Paid", type: "checkbox" },
		{ id: WHEN, name: "When", type: "date" },
	],
	views: [{ id: "viewaaaaaaaa", name: "Table", kind: "table" }],
	roles: {},
};

let api: FakeNotesDbApi;
let server: FakeNotesServer;
let entries: DbEntry[];

async function mount(options: { readOnly?: boolean; page?: string } = {}) {
	entries = [
		fakeEntry("Order tiles", { [COST]: 420 }, "1"),
		fakeEntry("Fix the tap", {}, "2"),
	];
	if (options.page)
		entries[0] = { ...(entries[0] as DbEntry), pageId: options.page };
	api = new FakeNotesDbApi(schema, entries);
	return show(options);
}

async function show(options: { readOnly?: boolean } = {}) {
	const notes = new FakeNotesApi();
	notes.db = api;
	const view = render(
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage
					createSocket={server.createSocket}
					id={DB_ID}
					name="House jobs"
					pages={[]}
					readOnly={options.readOnly ?? false}
				/>
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await screen.findByRole("grid");
	return view;
}

const first = () => entries[0] as DbEntry;
const panel = () => screen.getByRole("dialog", { name: "Entry in House jobs" });
const noteText = () =>
	within(panel()).findByRole("textbox", { name: "Note text" });
const serverText = () =>
	String(server.doc.get("content", Y.XmlText).toString());
const openFirst = async () => {
	await userEvent.click(
		screen.getByRole("button", { name: "Open Order tiles" }),
	);
	await screen.findByRole("dialog", { name: "Entry in House jobs" });
};
const close = () =>
	userEvent.click(within(panel()).getByRole("button", { name: "Close" }));
const cell = (column: string) =>
	document.querySelector<HTMLElement>(
		`[data-cell="${first().id}:${column}"]`,
	) as HTMLElement;
const offline = () => act(() => api.online(false));
const online = () => act(() => api.online(true));

/** Types into the page while its connection is down. */
async function typeOffline(text: string) {
	await noteText();
	await waitFor(() => expect(made.editors.length).toBeGreaterThan(0));
	server.reachable = false;
	act(() => server.dropAll());
	const editor = made.editors.at(-1) as PlateEditor;
	await act(async () => {
		editor.tf.select(editor.api.end([]));
		editor.tf.insertText(text);
	});
}
const backAgain = () => {
	server.reachable = true;
	act(() => {
		server.dropAll();
		window.dispatchEvent(new Event("online"));
	});
};

beforeEach(() => {
	mockViewport(true);
	installEditorDom();
	localStorage.clear();
	server = new FakeNotesServer();
	made.editors = [];
});

describe("without a connection", () => {
	it("says so, is read only, and goes on by itself", async () => {
		await mount();
		offline();
		expect(screen.getByText("Offline")).toBeTruthy();
		expect(screen.getByText(/You can read this database\./)).toBeTruthy();
		expect(
			screen.getByRole<HTMLButtonElement>("button", { name: "New entry" })
				.disabled,
		).toBe(true);
		expect(screen.queryByRole("button", { name: "Add a column" })).toBeNull();
		online();
		await waitFor(() => expect(screen.queryByText("Offline")).toBeNull());
		expect(
			screen.getByRole<HTMLButtonElement>("button", { name: "New entry" })
				.disabled,
		).toBe(false);
	});

	it("keeps a typed value in its editor and says that it is not saved", async () => {
		await mount();
		await userEvent.click(cell(COST));
		const input = await screen.findByRole<HTMLInputElement>("textbox", {
			name: "Cost of Order tiles",
		});
		await userEvent.clear(input);
		offline();
		await userEvent.type(input, "99{Enter}");
		expect(input.value).toBe("99");
		expect(await screen.findAllByText(/you are offline/i)).not.toHaveLength(0);
		expect(api.called("change")).toEqual([]);
	});
});

describe("a change from elsewhere under one's hands", () => {
	it("says so when the entry that is being typed in is deleted", async () => {
		await mount();
		await userEvent.click(cell(COST));
		const input = await screen.findByRole<HTMLInputElement>("textbox", {
			name: "Cost of Order tiles",
		});
		await userEvent.clear(input);
		await userEvent.type(input, "99");
		act(() => api.remote([{ op: "entry.delete", entry: first().id, at: 9 }]));
		await screen.findByText("This entry was deleted meanwhile.");
		expect(input.value).toBe("99");
		await userEvent.type(input, "{Enter}");
		expect(api.called("change")).toEqual([]);
	});

	it("does not take a time that is being typed", async () => {
		await mount();
		const at = (hour: number) => new Date(2026, 11, 24, hour).getTime();
		const date = (hour: number) => ({
			op: "entry.set" as const,
			entry: first().id,
			column: WHEN,
			value: { time: true, start: at(hour) },
		});
		act(() => api.remote([date(9)]));
		await waitFor(() => expect(cell(WHEN).textContent).toContain("09:00"));
		await userEvent.click(cell(WHEN));
		const time = await screen.findByLabelText<HTMLInputElement>("Start time");
		time.focus();
		act(() => api.remote([date(11)]));
		await waitFor(() => expect(cell(WHEN).textContent).toContain("11:00"));
		expect(screen.getByLabelText("Start time")).toBe(time);
		expect(time.value).toBe("09:00");
		// Looked at and left: the other device's time stays.
		act(() => time.blur());
		expect(api.called("change")).toEqual([]);
		expect(time.value).toBe("11:00");
	});

	it("saves no old name over a new one that was only looked at", async () => {
		await mount();
		await userEvent.click(screen.getByRole("button", { name: "Cost" }));
		await userEvent.click(
			await screen.findByRole("button", { name: /Rename/ }),
		);
		await screen.findByDisplayValue("Cost");
		act(() =>
			api.remote([{ op: "column.rename", column: COST, name: "Price" }]),
		);
		await screen.findByRole("button", { name: "Price" });
		await userEvent.click(screen.getByRole("grid"));
		await userEvent.click(document.body);
		expect(api.called("change")).toEqual([]);
	});
});

describe("a database with no column but the name", () => {
	it("is a table of names that takes new entries and opens them", async () => {
		api = new FakeNotesDbApi({ ...schema, columns: [] }, [
			fakeEntry("Order tiles", {}, "1"),
		]);
		entries = api.entryList();
		await show();
		expect(
			screen.getAllByRole("columnheader").map((h) => h.textContent),
		).toContain("Name");
		expect(screen.getByRole("button", { name: "New entry" })).toBeTruthy();
		await openFirst();
		expect(panel().textContent).toContain("Order tiles");
	});
});

describe("view only", () => {
	it("offers no change anywhere, and filter and sort stay one's own", async () => {
		await mount({ readOnly: true, page: "pageaaaaaaa1" });
		expect(screen.getByRole("grid").getAttribute("aria-readonly")).toBe("true");
		expect(
			screen.getByRole<HTMLButtonElement>("button", { name: "New entry" })
				.disabled,
		).toBe(true);
		for (const name of [
			"Add a column",
			"Add a view",
			"Columns in this view",
			"+ New entry",
		])
			expect(screen.queryByRole("button", { name })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Sort" }));
		await userEvent.click(await screen.findByRole("button", { name: "Cost" }));
		await screen.findByText("Only for you, not saved");
		await userEvent.keyboard("{Escape}");
		await openFirst();
		const editor = () => panel().querySelector("[data-slate-editor]");
		await waitFor(() => expect(editor()).not.toBeNull());
		expect(editor()?.getAttribute("contenteditable")).toBe("false");
		expect(api.called("change")).toEqual([]);
	});

	it("copies the focused cell", async () => {
		await mount({ readOnly: true });
		cell(COST).focus();
		const data = new Map<string, string>();
		const event = new Event("copy", { bubbles: true, cancelable: true });
		Object.assign(event, {
			clipboardData: {
				setData: (type: string, text: string) => data.set(type, text),
			},
		});
		act(() => {
			cell(COST).dispatchEvent(event);
		});
		expect(data.get("text/plain")).toBe("420");
	});
});

describe("text of an entry's page that could not be sent", () => {
	it("stays when the panel closes and is sent when the connection is back", async () => {
		await mount({ page: "pageaaaaaaa1" });
		await openFirst();
		await typeOffline("Ask the roofer");
		await close();
		expect(serverText()).not.toContain("Ask the roofer");
		backAgain();
		await waitFor(() => expect(serverText()).toContain("Ask the roofer"), {
			timeout: 4_000,
		});
		await waitFor(() => expect(localStorage.length).toBe(0));
	});

	it("stays when the next entry is shown", async () => {
		await mount({ page: "pageaaaaaaa1" });
		await openFirst();
		await typeOffline("Ask the roofer");
		await userEvent.click(
			within(panel()).getByRole("button", { name: "Next entry" }),
		);
		backAgain();
		await waitFor(() => expect(serverText()).toContain("Ask the roofer"), {
			timeout: 4_000,
		});
	});

	it("is still there after the window was closed, and is sent on the next visit", async () => {
		await mount({ page: "pageaaaaaaa1" });
		await openFirst();
		await typeOffline("Ask the roofer");
		cleanupNow();
		expect(serverText()).not.toContain("Ask the roofer");
		server = new FakeNotesServer();
		await show();
		await waitFor(() => expect(serverText()).toContain("Ask the roofer"), {
			timeout: 4_000,
		});
		await waitFor(() => expect(localStorage.length).toBe(0));
	});
});
