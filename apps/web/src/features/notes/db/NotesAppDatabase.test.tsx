import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi, makeNote } from "../fake-api";
import { NotesApp } from "../NotesApp";

vi.mock("../NoteEditorLazy", () => ({
	LazyNoteEditor: ({ noteId }: { noteId: string }) => (
		<div data-testid="editor">editor for {noteId}</div>
	),
}));

let api: FakeNotesApi;

function mount(nodes = [makeNote("home", { kind: "folder", title: "Home" })]) {
	api = new FakeNotesApi(nodes);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<NotesApp api={api} now={() => 5_000} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mockViewport(true);
	localStorage.clear();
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
		expect(screen.getByRole("button", { name: "Trash" })).toBeTruthy();
	});
});
