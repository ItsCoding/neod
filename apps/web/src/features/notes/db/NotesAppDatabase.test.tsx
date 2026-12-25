import { type DbEntry, dbState } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi, makeNote } from "../fake-api";
import { NotesApp, type NotesAppProps } from "../NotesApp";
import { forgetAllTyped, keepTyped, keptIn } from "./kept";

vi.mock("../NoteEditorLazy", () => ({
	LazyNoteEditor: ({ noteId }: { noteId: string }) => (
		<div data-testid="editor">editor for {noteId}</div>
	),
}));

let api: FakeNotesApi;

function mount(
	nodes = [makeNote("home", { kind: "folder", title: "Home" })],
	props: Partial<NotesAppProps> = {},
	prepare?: (api: FakeNotesApi) => void,
) {
	api = new FakeNotesApi(nodes);
	prepare?.(api);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<NotesApp api={api} now={() => 5_000} {...props} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mockViewport(true);
	localStorage.clear();
	forgetAllTyped();
});

const tree = () => screen.getByRole("tree", { name: "Notes" });

describe("databases in the Notes app", () => {
	it("makes a database from a template and opens it", async () => {
		mount();
		await userEvent.click(
			await within(screen.getByLabelText("Notes sidebar")).findByRole(
				"button",
				{ name: "More kinds of page" },
			),
		);
		await userEvent.click(
			screen.getByRole("menuitem", { name: "New database" }),
		);
		const dialog = await screen.findByRole("dialog", { name: "New database" });
		await userEvent.type(
			within(dialog).getByRole("textbox", { name: "Name" }),
			"Seed orders",
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: /Reading list/ }),
		);
		expect(
			await screen.findByRole("grid", { name: "Seed orders" }),
		).toBeTruthy();
		expect(api.db.called("create")).toEqual([
			{ parentId: null, title: "Seed orders", template: "reading" },
		]);
		expect(screen.queryByTestId("editor")).toBeNull();
		// A table takes the whole width anyway.
		expect(screen.queryByRole("button", { name: "Full width" })).toBeNull();
		expect(within(tree()).getByText("Seed orders")).toBeTruthy();
	});

	it("needs a name", async () => {
		mount();
		await userEvent.click(
			await screen.findByRole("button", { name: "More kinds of page" }),
		);
		await userEvent.click(
			screen.getByRole("menuitem", { name: "New database" }),
		);
		const dialog = await screen.findByRole("dialog", { name: "New database" });
		await userEvent.click(
			within(dialog).getByRole("button", { name: /Empty table/ }),
		);
		expect(within(dialog).getByText("Give it a title")).toBeTruthy();
		expect(api.db.called("create")).toEqual([]);
	});

	it("leaves the pages of entries out of the tree and marks a database", async () => {
		mount([
			makeNote("jobs", { title: "House jobs", database: true }),
			makeNote("tiles", {
				title: "Tiles page",
				parentId: "jobs00000000",
				entryOf: "jobs00000000",
			}),
			makeNote("gone", {
				title: "Old entry page",
				entryOf: "jobs00000000",
				trashedAt: 3,
			}),
		]);
		await waitFor(() =>
			expect(within(tree()).getByText("House jobs")).toBeTruthy(),
		);
		expect(within(tree()).queryByText("Tiles page")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Trash" }));
		expect(screen.getByText("The trash is empty")).toBeTruthy();
	});

	it("says what goes with a database when it is deleted for good", async () => {
		mount([
			makeNote("jobs", {
				title: "House jobs",
				database: true,
				trashedAt: 4_000,
			}),
		]);
		await userEvent.click(await screen.findByRole("button", { name: /Trash/ }));
		await userEvent.click(
			await screen.findByRole("button", { name: "Delete House jobs forever" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			'"House jobs" will be removed for good, with all its entries, their pages and files, and its history. This cannot be undone.',
		);
		await waitFor(() =>
			expect(
				within(dialog).getByRole<HTMLButtonElement>("button", {
					name: "Delete database",
				}).disabled,
			).toBe(false),
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete database" }),
		);
		await waitFor(() => expect(api.called("deleteForever")).toHaveLength(1));
	});

	const jobs = () => [
		makeNote("jobs", { title: "House jobs", database: true }),
		makeNote("tiles", {
			title: "Order tiles",
			parentId: "jobs00000000",
			entryOf: "jobs00000000",
		}),
	];
	const withEntry = () => {
		api.db.seed(["Order tiles"]);
		const entry = api.db.entryList()[0] as DbEntry;
		api.db.state = dbState(api.db.schema, [
			{ ...entry, pageId: "tiles0000000" },
		]);
	};

	it("shows an entry's page as its database with the entry in the panel", async () => {
		const opened: (string | null)[] = [];
		mount(jobs(), {
			noteId: "tiles0000000",
			onOpenNote: (id) => opened.push(id),
		});
		withEntry();
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		await within(panel).findByRole("button", { name: "Name: Order tiles" });
		expect(screen.getByRole("grid", { name: "House jobs" })).toBeTruthy();
		expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
			"House jobs",
		);
		await userEvent.click(within(panel).getByRole("button", { name: "Close" }));
		expect(opened).toEqual(["jobs00000000"]);
	});

	it("says in search results which database an entry is in, and opens it there", async () => {
		mount(jobs());
		withEntry();
		await userEvent.type(
			within(screen.getByLabelText("Notes sidebar")).getByRole("searchbox"),
			"tiles",
		);
		const results = await screen.findByRole("list", { name: "Search results" });
		expect(results.textContent).toContain("Entry in House jobs");
		await userEvent.click(within(results).getByRole("button"));
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		await within(panel).findByRole("button", { name: "Name: Order tiles" });
		// The database, not the entry's page, is what this browser opens next time.
		expect(localStorage.getItem("neo.notes.last-open")).toBe("jobs00000000");
	});

	const twoEntries = () => [
		...jobs(),
		makeNote("taps", {
			title: "Fix the tap",
			parentId: "jobs00000000",
			entryOf: "jobs00000000",
		}),
	];
	const withTwo = () => {
		api.db.seed(["Order tiles", "Fix the tap", "No page"]);
		const [a, b, c] = api.db.entryList() as [DbEntry, DbEntry, DbEntry];
		api.db.state = dbState(api.db.schema, [
			{ ...a, pageId: "tiles0000000" },
			{ ...b, pageId: "taps00000000" },
			c,
		]);
	};

	it("lets the address follow the next and the previous entry", async () => {
		const opened: (string | null)[] = [];
		mount(twoEntries(), {
			noteId: "tiles0000000",
			onOpenNote: (id) => opened.push(id),
		});
		withTwo();
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		await within(panel).findByRole("button", { name: "Name: Order tiles" });
		const next = () =>
			userEvent.click(
				within(panel).getByRole("button", { name: "Next entry" }),
			);
		await next();
		await within(panel).findByRole("button", { name: "Name: Fix the tap" });
		expect(opened).toEqual(["taps00000000"]);
		await next();
		await within(panel).findByRole("button", { name: "Name: No page" });
		expect(opened).toEqual(["taps00000000", "jobs00000000"]);
	});

	it("offers to bring back the deleted entry a link names", async () => {
		const nodes = jobs();
		(nodes[1] as { trashedAt: number | null }).trashedAt = 3;
		mount(nodes, { noteId: "tiles0000000" });
		withEntry();
		const entry = api.db.entryList()[0] as DbEntry;
		api.db.state = dbState(api.db.schema, [{ ...entry, deletedAt: 3 }]);
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		await userEvent.click(
			await within(panel).findByRole("button", { name: "Bring it back" }),
		);
		await waitFor(() =>
			expect(api.db.state.entries.get(entry.id)?.deletedAt).toBeNull(),
		);
	});

	describe("an address that names an entry", () => {
		const panel = () =>
			screen.findByRole("dialog", { name: "Entry in House jobs" });
		const page = (entry?: string, opened: (string | null)[] = []) => (
			<QueryClientProvider client={client}>
				<ToastProvider>
					<NotesApp
						api={api}
						entry={entry}
						noteId="jobs00000000"
						now={() => 5_000}
						onOpenNote={(id) => opened.push(id)}
					/>
				</ToastProvider>
			</QueryClientProvider>
		);
		let client: QueryClient;
		const start = () => {
			client = new QueryClient({
				defaultOptions: { queries: { retry: false, gcTime: 0 } },
			});
			api = new FakeNotesApi(jobs());
			withEntry();
			return api.db.entryList()[0]?.id as string;
		};

		it("opens it in the panel, and leaves the address once that is closed", async () => {
			const id = start();
			const opened: (string | null)[] = [];
			render(page(id, opened));
			await within(await panel()).findByRole("button", {
				name: "Name: Order tiles",
			});
			expect(opened).toEqual([]);
			await userEvent.click(
				within(await panel()).getByRole("button", { name: "Close" }),
			);
			await waitFor(() => expect(opened).toEqual(["jobs00000000"]));
		});

		it("opens it also when the database is open already", async () => {
			const id = start();
			const shown = render(page());
			await screen.findByRole("grid", { name: "House jobs" });
			expect(screen.queryByRole("dialog")).toBeNull();
			shown.rerender(page(id));
			await within(await panel()).findByRole("button", {
				name: "Name: Order tiles",
			});
			// Back: the address names the database again.
			shown.rerender(page());
			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		});

		it("says when the entry is gone", async () => {
			start();
			render(page("nothingthere"));
			await within(await panel()).findByText(/deleted or no longer exists/);
		});
	});

	it("has the history and the deleted entries in the database's menu", async () => {
		mount([makeNote("jobs", { title: "House jobs", database: true })], {
			noteId: "jobs00000000",
		});
		await screen.findByRole("grid", { name: "House jobs" });
		const choose = async (name: string) => {
			await userEvent.click(
				screen.getByRole("button", { name: "Page actions" }),
			);
			await userEvent.click(screen.getByRole("menuitem", { name }));
		};
		await choose("Version history");
		const history = await screen.findByRole("dialog", {
			name: "Columns and views of “House jobs”",
		});
		await userEvent.click(
			within(history).getByRole("button", { name: "Close" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await choose("Deleted entries");
		await screen.findByRole("dialog", {
			name: "Deleted entries of “House jobs”",
		});
		expect(api.called("versions.list")).toEqual([]);
	});

	const openEntry = async () => {
		mount(jobs(), { noteId: "tiles0000000" });
		withEntry();
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		await within(panel).findByTestId("editor");
		return panel;
	};

	it("gives an entry's page its tags", async () => {
		const panel = await openEntry();
		await userEvent.type(
			within(panel).getByRole("combobox", { name: "Add a tag" }),
			"roof{Enter}",
		);
		await waitFor(() =>
			expect(api.called("setTags")).toEqual([
				{ id: "tiles0000000", tags: ["roof"] },
			]),
		);
		expect(
			within(panel).getByRole("list", { name: "Tags" }).textContent,
		).toContain("roof");
	});

	it("shows the version history of an entry's page inside the panel", async () => {
		const panel = await openEntry();
		api.versionRows.push({
			id: "version00001",
			noteId: "tiles0000000",
			at: 1_000,
			device: "Laptop",
			reason: "edit",
			name: "Before the order",
			size: 1,
			content: [{ type: "p", children: [{ text: "old" }] }],
		});
		const button = within(panel).getByRole("button", {
			name: "Version history",
		});
		await userEvent.click(button);
		const history = await within(panel).findByRole("region", {
			name: "History",
		});
		await within(history).findByText("Before the order");
		expect(within(panel).queryByRole("button", { name: /^Name:/ })).toBeNull();
		// The editor stays, so that what is typed goes on being sent.
		expect(within(panel).getByTestId("editor")).toBeTruthy();
		await userEvent.keyboard("{Escape}");
		expect(within(panel).queryByRole("region", { name: "History" })).toBeNull();
		await within(panel).findByRole("button", { name: "Name: Order tiles" });
		expect(screen.getByRole("dialog", { name: "Entry in House jobs" })).toBe(
			panel,
		);
	});
});

describe("values kept for a database", () => {
	const keep = (databaseId: string, text: string) =>
		keepTyped(`${databaseId}:cell`, {
			databaseId,
			what: `Cost of ${text}`,
			text,
			was: "",
		});
	const database = (id: string, trashedAt: number | null = null) =>
		makeNote(id, { title: id, database: true, trashedAt });

	it("are forgotten, and said, when the tree has the database no more", async () => {
		keep("gonedbaaaaaa", "Roof");
		keep("trashdbaaaaa", "Door");
		mount([database("trashdbaaaaa", 4)]);
		expect(
			await screen.findByText(
				/Cost of Roof\. The database was deleted meanwhile\..*“Roof”/,
			),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy text" })).toBeTruthy();
		expect(keptIn("gonedbaaaaaa")).toEqual([]);
		expect(keptIn("trashdbaaaaa")).toHaveLength(1);
	});

	it("stay when the tree could not be read", async () => {
		keep("gonedbaaaaaa", "Roof");
		mount([], {}, (made) => {
			made.tree = () => Promise.reject(new Error("no"));
		});
		await screen.findByRole("button", { name: /Try again|Retry/ });
		expect(keptIn("gonedbaaaaaa")).toHaveLength(1);
	});
});
