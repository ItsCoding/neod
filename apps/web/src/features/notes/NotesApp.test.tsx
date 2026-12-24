import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	createEvent,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { DONE } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi, makeNote } from "./fake-api";
import { NotesApp, type NotesAppProps } from "./NotesApp";

const access = vi.hoisted(() => ({ notes: "full" as "full" | "view" }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => ({ levels: { notes: access.notes }, network: "lan" }),
}));

// The editor is tested on its own (editor/*.test.tsx); here it is a stand-in that says which page is open.
vi.mock("./NoteEditorLazy", () => ({
	LazyNoteEditor: ({
		noteId,
		onState,
		autoFocus,
		fullWidth,
		readOnly,
	}: {
		readOnly?: boolean;
		fullWidth?: boolean;
		noteId: string;
		onState: (s: "synced") => void;
		autoFocus?: boolean;
	}) => {
		onState("synced");
		return (
			<div
				data-autofocus={String(Boolean(autoFocus))}
				data-full={String(Boolean(fullWidth))}
				data-readonly={String(Boolean(readOnly))}
				data-testid="editor"
			>
				editor for {noteId}
			</div>
		);
	},
}));

const id = (name: string) => name.padEnd(12, "0").slice(0, 12);
const note = (name: string, over: Parameters<typeof makeNote>[1] = {}) =>
	makeNote(name, {
		...over,
		parentId: over.parentId ? id(over.parentId) : null,
	});

const check = (node: Element) =>
	axe(node, {
		rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
	});

function seed() {
	return [
		note("work", { kind: "folder", sort: 0 }),
		note("plans", { kind: "folder", parentId: "work", sort: 0 }),
		note("q1", { parentId: "plans", sort: 0, tags: ["plan"] }),
		note("minutes", { parentId: "work", sort: 1, tags: ["plan", "team"] }),
		note("home", { sort: 1 }),
	];
}

let api: FakeNotesApi;

function mount(props: Partial<NotesAppProps> = {}, nodes = seed()) {
	api = new FakeNotesApi(nodes);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<NotesApp api={api} now={() => 5_000} {...props} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const tree = () => screen.getByRole("tree", { name: "Notes" });
const rowOf = (title: string) =>
	within(tree()).getByText(title).closest("[role=treeitem]") as HTMLElement;
const titles = () =>
	within(tree())
		.getAllByRole("treeitem")
		.map((row) => row.querySelector(".nt-title")?.textContent);

beforeEach(() => {
	mockViewport(true);
});
afterEach(() => {
	vi.useRealTimers();
});

describe("who may only view", () => {
	afterEach(() => {
		access.notes = "full";
	});

	it("cannot type into a normal page", async () => {
		access.notes = "view";
		mount({ noteId: id("home") });
		expect(
			(await screen.findByTestId("editor")).getAttribute("data-readonly"),
		).toBe("true");
	});
});

describe("the tree", () => {
	it("lists folders and pages, folders closed", async () => {
		mount();
		await screen.findByRole("tree");
		expect(titles()).toEqual(["work", "home"]);
		expect(rowOf("work").getAttribute("aria-expanded")).toBe("false");
		expect(rowOf("home").getAttribute("aria-expanded")).toBeNull();
	});

	it("opens a folder on click and a page on click", async () => {
		mount();
		await screen.findByRole("tree");
		await userEvent.click(rowOf("work"));
		expect(titles()).toEqual(["work", "plans", "minutes", "home"]);
		await userEvent.click(rowOf("minutes"));
		expect((await screen.findByTestId("editor")).textContent).toContain(
			id("minutes"),
		);
		expect(rowOf("minutes").getAttribute("aria-selected")).toBe("true");
	});

	it("can be walked with the keyboard (arrows, Enter, Home/End)", async () => {
		mount();
		await screen.findByRole("tree");
		rowOf("work").focus();
		await userEvent.keyboard("{ArrowRight}");
		expect(titles()).toEqual(["work", "plans", "minutes", "home"]);
		// Focus follows on the next frame, so wait for it before the next key.
		await userEvent.keyboard("{ArrowRight}");
		await waitFor(() => expect(document.activeElement).toBe(rowOf("plans")));
		await userEvent.keyboard("{ArrowDown}");
		await waitFor(() => expect(document.activeElement).toBe(rowOf("minutes")));
		await userEvent.keyboard("{ArrowLeft}");
		await waitFor(() => expect(document.activeElement).toBe(rowOf("work")));
		await userEvent.keyboard("{End}");
		await waitFor(() => expect(document.activeElement).toBe(rowOf("home")));
		await userEvent.keyboard("{Enter}");
		expect((await screen.findByTestId("editor")).textContent).toContain(
			id("home"),
		);
		await userEvent.keyboard("{Home}");
		await waitFor(() => expect(document.activeElement).toBe(rowOf("work")));
		await userEvent.keyboard("{ArrowLeft}");
		expect(titles()).toEqual(["work", "home"]);
	});

	it("renames with F2", async () => {
		mount();
		await screen.findByRole("tree");
		rowOf("home").focus();
		await userEvent.keyboard("{F2}");
		const dialog = await screen.findByRole("dialog");
		const field = within(dialog).getByLabelText("Title");
		expect((field as HTMLInputElement).value).toBe("home");
		await userEvent.clear(field);
		await userEvent.type(field, "House");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Rename" }),
		);
		await waitFor(() => expect(titles()).toContain("House"));
		expect(api.called("rename")).toEqual([{ id: id("home"), title: "House" }]);
	});

	it("shows the new title at once and puts the old one back with a reason when the server refuses", async () => {
		mount();
		await screen.findByRole("tree");
		let release: () => void = () => {};
		api.holding = new Promise((resolve) => {
			release = resolve;
		});
		api.failNext.set("rename", new Error("Title already used"));
		rowOf("home").focus();
		await userEvent.keyboard("{F2}");
		const dialog = await screen.findByRole("dialog");
		const field = within(dialog).getByLabelText("Title");
		await userEvent.clear(field);
		await userEvent.type(field, "House");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Rename" }),
		);
		// the server has not answered: the tree already says House and the dialog is gone
		await waitFor(() => expect(titles()).toContain("House"));
		expect(screen.queryByRole("dialog")).toBeNull();
		release();
		expect(await screen.findByText(/Could not rename "home"/)).toBeTruthy();
		expect(await screen.findByText("Title already used")).toBeTruthy();
		await waitFor(() => expect(titles()).toContain("home"));
	});

	it("moves to the trash at once; a refusal brings the page back with a toast", async () => {
		mount();
		await screen.findByRole("tree");
		api.failNext.set("trash", new Error("Disk is read-only"));
		rowOf("home").focus();
		await userEvent.keyboard("{Delete}");
		expect(
			await screen.findByText(/Could not move "home" to the trash/),
		).toBeTruthy();
		expect(await screen.findByText("Disk is read-only")).toBeTruthy();
		await waitFor(() => expect(titles()).toEqual(["work", "home"]));
		expect(screen.queryByText(/moved to the trash/)).toBeNull();
	});

	it("leaves the page that went to the trash without a question", async () => {
		const onOpenNote = vi.fn();
		mount({ noteId: id("home"), onOpenNote });
		await screen.findByRole("tree");
		rowOf("home").focus();
		await userEvent.keyboard("{Delete}");
		await waitFor(() => expect(onOpenNote).toHaveBeenCalledWith(null, DONE));
	});

	it("moves to the trash with Delete and offers Undo", async () => {
		mount();
		await screen.findByRole("tree");
		rowOf("home").focus();
		await userEvent.keyboard("{Delete}");
		await waitFor(() => expect(titles()).toEqual(["work"]));
		expect(await screen.findByText(/"home" moved to the trash/)).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		await waitFor(() => expect(titles()).toEqual(["work", "home"]));
		expect(api.called("restore")).toEqual([{ id: id("home") }]);
	});

	it("reorders with Alt+arrows", async () => {
		mount();
		await screen.findByRole("tree");
		rowOf("home").focus();
		await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
		await waitFor(() => expect(titles()).toEqual(["home", "work"]));
		expect(api.called("move")).toEqual([
			{ id: id("home"), parentId: null, index: 0 },
		]);
	});

	it("has a context menu with the same actions", async () => {
		mount();
		await screen.findByRole("tree");
		fireEvent.contextMenu(rowOf("work"));
		const menu = await screen.findByRole("menu");
		const labels = within(menu)
			.getAllByRole("menuitem")
			.map((item) => item.textContent?.replace(/\s+/g, " ").trim());
		expect(labels).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^New page here/),
				expect.stringMatching(/^New folder here/),
				expect.stringMatching(/^Rename/),
				expect.stringMatching(/^Move to…/),
				expect.stringMatching(/^Move to Trash/),
			]),
		);
		await userEvent.click(within(menu).getByText("New page here"));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("New page")).toBeTruthy();
	});

	it("moves with a dialog, the keyboard alternative to dragging", async () => {
		mount();
		await screen.findByRole("tree");
		rowOf("home").focus();
		fireEvent.contextMenu(rowOf("home"));
		await userEvent.click(await screen.findByText("Move to…"));
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(within(dialog).getByLabelText("work"));
		await userEvent.click(within(dialog).getByRole("button", { name: "Move" }));
		await waitFor(() => expect(api.called("move")).toHaveLength(1));
		expect(api.called("move")[0]).toMatchObject({
			id: id("home"),
			parentId: id("work"),
		});
		await waitFor(() =>
			expect(titles()).toEqual(["work", "plans", "minutes", "home"]),
		);
	});
});

describe("drag and drop", () => {
	const dt = () => ({
		setData: vi.fn(),
		effectAllowed: "",
		dropEffect: "",
	});

	it("drops a page onto a folder to move it in", async () => {
		mount();
		await screen.findByRole("tree");
		const data = dt();
		fireEvent.dragStart(rowOf("home"), { dataTransfer: data });
		fireEvent.dragOver(rowOf("work"), { dataTransfer: data });
		fireEvent.drop(rowOf("work"), { dataTransfer: data });
		await waitFor(() => expect(api.called("move")).toHaveLength(1));
		// Onto a folder: at the end of what is in it (plans, minutes).
		expect(api.called("move")[0]).toEqual({
			id: id("home"),
			parentId: id("work"),
			index: 2,
		});
	});

	it("drops between two rows to reorder", async () => {
		mount();
		await screen.findByRole("tree");
		const row = rowOf("home");
		row.getBoundingClientRect = () =>
			({
				top: 0,
				height: 100,
				bottom: 100,
				left: 0,
				right: 50,
				width: 50,
			}) as DOMRect;
		const work = rowOf("work");
		work.getBoundingClientRect = row.getBoundingClientRect;
		const data = dt();
		// jsdom has no DragEvent, so the pointer position is put on the event by hand.
		const at = (create: typeof createEvent.drop, y: number) => {
			const event = create(work, { dataTransfer: data });
			Object.defineProperty(event, "clientY", { value: y });
			return event;
		};
		fireEvent.dragStart(row, { dataTransfer: data });
		// The upper edge of the first row: in front of it.
		fireEvent(work, at(createEvent.dragOver, 5));
		fireEvent(work, at(createEvent.drop, 5));
		await waitFor(() => expect(api.called("move")).toHaveLength(1));
		expect(api.called("move")[0]).toEqual({
			id: id("home"),
			parentId: null,
			index: 0,
		});
	});

	it("shows the server's refusal when a folder is dropped into itself", async () => {
		mount();
		await screen.findByRole("tree");
		await userEvent.click(rowOf("work"));
		const data = dt();
		fireEvent.dragStart(rowOf("work"), { dataTransfer: data });
		fireEvent.dragOver(rowOf("plans"), { dataTransfer: data });
		fireEvent.drop(rowOf("plans"), { dataTransfer: data });
		expect(
			await screen.findByText("A folder cannot be moved into itself"),
		).toBeTruthy();
		expect(titles()).toContain("work");
	});
});

describe("creating", () => {
	it("creates a page in the open folder and opens it", async () => {
		mount();
		await screen.findByRole("tree");
		await userEvent.click(rowOf("work"));
		await userEvent.click(rowOf("minutes"));
		await screen.findByTestId("editor");
		await userEvent.click(screen.getByRole("button", { name: "New page" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.type(within(dialog).getByLabelText("Title"), "Ideas");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Create" }),
		);
		await waitFor(() => expect(api.called("create")).toHaveLength(1));
		expect(api.called("create")[0]).toEqual({
			parentId: id("work"),
			kind: "page",
			title: "Ideas",
		});
		const editor = await screen.findByTestId("editor");
		expect(editor.textContent).toContain("n00000000001");
		expect(titles()).toContain("Ideas");
		// a page that was just made opens with the cursor in it; a page opened from the tree does not
		expect(editor.getAttribute("data-autofocus")).toBe("true");
		await userEvent.click(rowOf("home"));
		await waitFor(() =>
			expect(screen.getByTestId("editor").getAttribute("data-autofocus")).toBe(
				"false",
			),
		);
	});

	it("refuses an empty title before asking the server", async () => {
		mount();
		await screen.findByRole("tree");
		await userEvent.click(screen.getByRole("button", { name: "New folder" }));
		const dialog = await screen.findByRole("dialog");
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Create",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		expect(api.called("create")).toHaveLength(0);
	});

	it("shows an empty state when there is nothing yet", async () => {
		mount({}, []);
		expect(await screen.findByText("No notes yet")).toBeTruthy();
		// one New page button, in the sidebar (the empty state points at it)
		expect(screen.getAllByRole("button", { name: "New page" })).toHaveLength(1);
	});
});

describe("tags and search", () => {
	it("adds and removes a tag of the open page", async () => {
		mount({ noteId: id("minutes") });
		await screen.findByTestId("editor");
		const tags = screen.getByRole("list", { name: "Tags" });
		expect(within(tags).getByText("plan")).toBeTruthy();
		await userEvent.type(screen.getByLabelText("Add a tag"), " Ideas {Enter}");
		await waitFor(() => expect(api.called("setTags")).toHaveLength(1));
		expect(api.called("setTags")[0]).toEqual({
			id: id("minutes"),
			tags: ["plan", "team", "ideas"],
		});
		await userEvent.click(screen.getByRole("button", { name: "Remove plan" }));
		await waitFor(() => expect(api.called("setTags")).toHaveLength(2));
		expect(api.called("setTags")[1]).toEqual({
			id: id("minutes"),
			tags: ["team", "ideas"],
		});
	});

	it("sits the tags behind the title, in the title's row", async () => {
		mount({ noteId: id("minutes") });
		await screen.findByTestId("editor");
		const title = screen.getByRole("heading", { level: 1 });
		const row = title.parentElement?.parentElement;
		expect(row?.className).toBe("nt-titlerow");
		expect(row?.contains(screen.getByRole("list", { name: "Tags" }))).toBe(
			true,
		);
		expect(row?.contains(screen.getByLabelText("Add a tag"))).toBe(true);
	});

	it("says why a tag is refused", async () => {
		mount({ noteId: id("minutes") });
		await screen.findByTestId("editor");
		await userEvent.type(screen.getByLabelText("Add a tag"), "-bad{Enter}");
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(api.called("setTags")).toHaveLength(0);
	});

	it("filters the sidebar by a tag chip", async () => {
		mount();
		await screen.findByRole("tree");
		const group = screen.getByRole("group", { name: "Filter by tag" });
		await userEvent.click(within(group).getByRole("button", { name: /^plan/ }));
		const results = await screen.findByRole("list", { name: "Search results" });
		await waitFor(() =>
			expect(within(results).getAllByRole("listitem")).toHaveLength(2),
		);
		expect(api.called("search")).toContainEqual({ query: "", tag: "plan" });
		await userEvent.click(within(group).getByRole("button", { name: /^plan/ }));
		await screen.findByRole("tree");
	});

	it("searches after a pause, shows the path, and opens the hit", async () => {
		mount();
		await screen.findByRole("tree");
		await userEvent.type(screen.getByLabelText("Search notes"), "min");
		// Typing is faster than the pause, so nothing has been asked yet.
		expect(api.called("search")).toHaveLength(0);
		const results = await screen.findByRole(
			"list",
			{ name: "Search results" },
			{ timeout: 3000 },
		);
		expect(api.called("search")).toEqual([{ query: "min", tag: undefined }]);
		const hit = await within(results).findByRole("button", { name: /minutes/ });
		expect(hit.textContent).toContain("work / minutes");
		await userEvent.click(hit);
		expect((await screen.findByTestId("editor")).textContent).toContain(
			id("minutes"),
		);
	});

	it("clears the search with Escape and shows the tree again", async () => {
		mount();
		await screen.findByRole("tree");
		const box = screen.getByLabelText("Search notes");
		await userEvent.type(box, "home");
		await screen.findByRole("list", { name: "Search results" });
		await userEvent.keyboard("{Escape}");
		await screen.findByRole("tree");
		expect((box as HTMLInputElement).value).toBe("");
	});
});

describe("the trash", () => {
	it("lists trashed notes and restores one", async () => {
		const nodes = seed();
		nodes[4] = { ...(nodes[4] as (typeof nodes)[number]), trashedAt: 4_000 };
		mount({}, nodes);
		await screen.findByRole("tree");
		expect(titles()).toEqual(["work"]);
		await userEvent.click(screen.getByRole("button", { name: /Trash/ }));
		const list = await screen.findByRole("list", { name: "Trash" });
		expect(within(list).getByText("home")).toBeTruthy();
		await userEvent.click(
			within(list).getByRole("button", { name: "Restore home" }),
		);
		await waitFor(() => expect(api.called("restore")).toHaveLength(1));
		await screen.findByText("The trash is empty");
	});

	it("asks before it deletes for good", async () => {
		const nodes = seed();
		nodes[4] = { ...(nodes[4] as (typeof nodes)[number]), trashedAt: 4_000 };
		mount({}, nodes);
		await screen.findByRole("tree");
		await userEvent.click(screen.getByRole("button", { name: /Trash/ }));
		await userEvent.click(
			await screen.findByRole("button", { name: "Delete home forever" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/cannot be undone/)).toBeTruthy();
		expect(api.called("deleteForever")).toHaveLength(0);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Cancel" }),
		);
		expect(api.called("deleteForever")).toHaveLength(0);

		await userEvent.click(
			screen.getByRole("button", { name: "Delete home forever" }),
		);
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Delete page",
			}),
		);
		await waitFor(() =>
			expect(api.called("deleteForever")).toEqual([{ id: id("home") }]),
		);
		await screen.findByText("The trash is empty");
	});

	it("tells that the open note was trashed (on another device)", async () => {
		mount({ noteId: id("home") });
		await screen.findByTestId("editor");
		await act(async () => {
			await api.trash({ id: id("home") });
		});
		// The next read of the tree shows it.
		fireEvent.focus(window);
		window.dispatchEvent(new Event("visibilitychange"));
		await userEvent.click(screen.getByRole("button", { name: /Trash/ }));
		await userEvent.click(screen.getByRole("button", { name: "Notes" }));
		await screen.findByText("This note is in the trash");
	});
});

describe("remembering the open page", () => {
	it("opens the last page of this browser again", async () => {
		const first = mount();
		await screen.findByRole("tree");
		await userEvent.click(rowOf("home"));
		await screen.findByTestId("editor");
		expect(localStorage.getItem("neo.notes.last-open")).toBe(id("home"));
		first.unmount();

		mount();
		expect((await screen.findByTestId("editor")).textContent).toContain(
			id("home"),
		);
	});

	it("forgets a page that is gone", async () => {
		localStorage.setItem("neo.notes.last-open", id("ghost"));
		mount();
		await screen.findByRole("tree");
		expect(screen.queryByTestId("editor")).toBeNull();
		expect(screen.getByText("No page open")).toBeTruthy();
	});

	it("opens the page of a deep link and tells the host", async () => {
		const onOpenNote = vi.fn();
		mount({ noteId: id("minutes"), onOpenNote });
		expect((await screen.findByTestId("editor")).textContent).toContain(
			id("minutes"),
		);
		await userEvent.click(rowOf("home"));
		expect(onOpenNote).toHaveBeenCalledWith(id("home"));
	});

	it("shows the page, not the list, in a narrow box when the address names one", async () => {
		const view = mount({ noteId: id("minutes") });
		await screen.findByTestId("editor");
		expect(view.container.querySelector(".nt")?.getAttribute("data-pane")).toBe(
			"note",
		);
	});
});

describe("the status line and the narrow layout", () => {
	it.each([
		[{ kind: "nas", share: "nas1", warning: null }, /on the NAS \(nas1\)/],
		[
			{
				kind: "local",
				share: null,
				warning: "kept on this machine's disk only",
			},
			/stay on the host.s disk/,
		],
		[
			{ kind: "down", share: "nas1", warning: "share not mounted" },
			/NAS storage is down.*not mounted/,
		],
		[
			{ kind: "unconfigured", share: null, warning: null },
			/No storage is set up/,
		],
	] as const)("shows the storage state %j", async (storage, text) => {
		api = new FakeNotesApi(seed());
		api.statusValue = {
			storage: { ...storage, freeBytes: null },
			backup: { lastOk: null, lastError: null, pending: 0 },
			filesBytes: 0,
		};
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<NotesApp api={api} />
				</ToastProvider>
			</QueryClientProvider>,
		);
		expect(await screen.findByText(text)).toBeTruthy();
	});

	it("shows the state of the JSON backup", async () => {
		api = new FakeNotesApi(seed());
		api.statusValue = {
			storage: { kind: "nas", share: "nas1", warning: null, freeBytes: null },
			backup: { lastOk: 1_000, lastError: "NAS busy", pending: 3 },
			filesBytes: 0,
		};
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<NotesApp api={api} now={() => 61_000} />
				</ToastProvider>
			</QueryClientProvider>,
		);
		expect(await screen.findByText(/Backup failing: NAS busy/)).toBeTruthy();
	});

	it("says so when the status cannot be read", async () => {
		api = new FakeNotesApi(seed());
		api.statusFails = true;
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<NotesApp api={api} />
				</ToastProvider>
			</QueryClientProvider>,
		);
		expect(await screen.findByText("Storage status unavailable")).toBeTruthy();
	});

	it("switches between the list and the page in a narrow box", async () => {
		const view = mount();
		await screen.findByRole("tree");
		const root = view.container.querySelector(".nt") as HTMLElement;
		expect(root.dataset.pane).toBe("tree");
		await userEvent.click(rowOf("home"));
		await screen.findByTestId("editor");
		expect(root.dataset.pane).toBe("note");
		await userEvent.click(
			screen.getByRole("button", { name: "Back to the list" }),
		);
		expect(root.dataset.pane).toBe("tree");
	});

	it("has no axe violations", async () => {
		const view = mount({ noteId: id("minutes") });
		await screen.findByTestId("editor");
		await userEvent.click(rowOf("work")).catch(() => {});
		const { violations } = await check(view.container);
		expect(
			violations.map(
				(v) =>
					`${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(" | ")}`,
			),
		).toEqual([]);
	});
});

describe("page width", () => {
	const widthButton = () => screen.getByRole("button", { name: "Full width" });
	const full = () => screen.getByTestId("editor").getAttribute("data-full");

	it("switches the open page between normal and full width", async () => {
		mount({ noteId: id("home") });
		await screen.findByTestId("editor");
		expect(widthButton().getAttribute("aria-pressed")).toBe("false");
		expect(full()).toBe("false");
		await userEvent.click(widthButton());
		await waitFor(() => expect(full()).toBe("true"));
		expect(widthButton().getAttribute("aria-pressed")).toBe("true");
		await userEvent.click(widthButton());
		await waitFor(() => expect(full()).toBe("false"));
		expect(api.called("setWidth")).toEqual([
			{ id: id("home"), fullWidth: true },
			{ id: id("home"), fullWidth: false },
		]);
	});

	it("changes at once and goes back with a reason when the server refuses", async () => {
		mount({ noteId: id("home") });
		await screen.findByTestId("editor");
		let release: () => void = () => {};
		api.holding = new Promise((resolve) => {
			release = resolve;
		});
		api.failNext.set("setWidth", new Error("Read-only"));
		await userEvent.click(widthButton());
		await waitFor(() => expect(full()).toBe("true"));
		release();
		expect(
			await screen.findByText(/Could not change the width of "home"/),
		).toBeTruthy();
		await waitFor(() => expect(full()).toBe("false"));
	});
});
