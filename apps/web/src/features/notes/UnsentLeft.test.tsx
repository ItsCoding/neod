// The notice for text that nothing sends by itself any more.
import type { NoteNode } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readDraft, writeDraft } from "./db/drafts";
import { setPlace } from "./editor/unsent";
import { FakeNotesApi } from "./fake-api";
import { NotesApiContext } from "./queries";
import { UnsentNotice } from "./UnsentNotice";

const node = (id: string, title: string, more: Partial<NoteNode> = {}) =>
	({ id, title, trashedAt: null, ...more }) as NoteNode;
const DB = "dbaaaaaaaaaa";

beforeEach(() => {
	localStorage.clear();
	setPlace("neod-one");
});
afterEach(() => setPlace(undefined));

const kept = (note: string, more: object) =>
	localStorage.setItem(
		`neo.notes.unsent.${note}.tab`,
		JSON.stringify({
			v: 2,
			place: "neod-one",
			base: [],
			update: "AAA=",
			text: "My words",
			at: 1,
			...more,
		}),
	);

function mount(nodes: NoteNode[], deletedAt: number | null = null) {
	const api = new FakeNotesApi();
	api.db = {
		entry: async () => ({ deletedAt }),
	} as never;
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<NotesApiContext.Provider value={api}>
				<UnsentNotice
					nodes={nodes}
					readOnly={false}
					treeAt={Date.now() + 1}
				/>
			</NotesApiContext.Provider>
		</QueryClientProvider>,
	);
}

describe("text that stays on this device", () => {
	it("is listed for a draft of a deleted entry, with Copy and Discard", async () => {
		writeDraft("entry1", "Lost words", DB);
		mount([node(DB, "Jobs")], 5);
		expect(await screen.findByText("Lost words")).toBeTruthy();
		expect(screen.getByText(/Deleted entries/)).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		await userEvent.click(screen.getByRole("button", { name: "Discard text" }));
		await waitFor(() => expect(readDraft("entry1")).toBe(""));
	});

	it("is not listed while the entry is there to take it", async () => {
		writeDraft("entry1", "Waiting words", DB);
		mount([node(DB, "Jobs")]);
		await new Promise((done) => setTimeout(done, 100));
		expect(screen.queryByText("Waiting words")).toBeNull();
	});

	it("names where an entry's page in the trash is brought back", () => {
		kept("page1", { databaseId: DB, entryId: "entry1" });
		mount([node(DB, "Jobs"), node("page1", "Fix", { trashedAt: 3 })]);
		const said = document.body.textContent;
		expect(said).toContain("Deleted entries");
		expect(said).toContain("“Jobs”");
		expect(said).not.toContain("Restore it and open it");
	});

	it("says that a stale copy was not sent, although its page is there", () => {
		kept("page1", { stale: true });
		mount([node("page1", "Fix")]);
		expect(screen.getByText("My words")).toBeTruthy();
		expect(document.body.textContent).toContain("older state");
	});

	it("of another neod is one line without its text", async () => {
		kept("page1", { place: "neod-old" });
		writeDraft("entry1", "Their draft", DB);
		setPlace("neod-two");
		mount([]);
		expect(document.body.textContent).toContain("another neod");
		expect(document.body.textContent).not.toContain("My words");
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		await userEvent.click(screen.getByRole("button", { name: "Discard text" }));
		await waitFor(() => expect(localStorage.length).toBe(0));
	});
});
