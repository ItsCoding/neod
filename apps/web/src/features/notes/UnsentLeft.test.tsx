// The notice for text that nothing sends by itself any more.
import type { NoteNode } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { readDraft, writeDraft } from "./db/drafts";
import { OwnText } from "./db/OwnText";
import { createKeeper, setPlace } from "./editor/unsent";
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
				<UnsentNotice nodes={nodes} readOnly={false} treeAt={Date.now() + 1} />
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

	it("says that deletions were not made either, for a stale copy that held some", () => {
		kept("page1", { stale: true, cut: true });
		mount([node("page1", "Fix")]);
		expect(document.body.textContent).toContain(
			"What you deleted there was not deleted either.",
		);
	});

	it("says “Changes without text” for a change that has none, with Discard only", () => {
		kept("page1", { stale: true, text: "" });
		mount([node("page1", "Fix")]);
		expect(screen.getByText("Changes without text")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Copy text" })).toBeNull();
		expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
	});

	it("says at Discard that an open page still holds the text", async () => {
		kept("page1", { stale: true });
		mount([node("page1", "Fix")]);
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		expect(screen.getByRole("dialog").textContent).toContain(
			"a page that is open still shows it",
		);
	});

	it("shows text although the clock was set back behind it", () => {
		kept("page1", { at: Date.now() + 3_600_000 });
		render(
			<QueryClientProvider client={new QueryClient()}>
				<UnsentNotice nodes={[]} readOnly={false} treeAt={Date.now()} />
			</QueryClientProvider>,
		);
		expect(screen.getByText("My words")).toBeTruthy();
	});

	it("does not open a database's own text for a copy that is not sent", () => {
		kept(DB, { stale: true });
		const view = render(
			<OwnText hasText={false} id={DB} notify={() => {}} readOnly={false} />,
		);
		expect(view.container.textContent).toBe("");
	});

	it("warns while text is only in this window, and asks before it closes", () => {
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new DOMException("full", "QuotaExceededError");
		});
		const doc = new Y.Doc();
		const keeper = createKeeper(doc, "page1");
		doc.getText("t").insert(0, "x");
		keeper.typed();
		keeper.flush();
		mount([node("page1", "Fix")]);
		expect(screen.getByText("Text is only in this window")).toBeTruthy();
		const closing = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(closing);
		expect(closing.defaultPrevented).toBe(true);
		vi.restoreAllMocks();
		keeper.confirmed();
		const after = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(after);
		expect(after.defaultPrevented).toBe(false);
	});

	it("of another neod is one line without its text", async () => {
		kept("page1", { place: "neod-old" });
		writeDraft("entry1", "Their draft", DB);
		// another window: one keeps the first it heard
		setPlace(undefined);
		setPlace("neod-two");
		mount([]);
		expect(document.body.textContent).toContain("another neod");
		expect(document.body.textContent).not.toContain("My words");
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		await userEvent.click(screen.getByRole("button", { name: "Discard text" }));
		await waitFor(() => expect(localStorage.length).toBe(0));
	});
});
