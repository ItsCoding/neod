// The start of the app with a database open: what was kept for its entries is sent although it is not known yet which
// Notes this is (`notes.status` is slow, or never answers).
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { installEditorDom } from "../editor/test-dom";
import { FakeNotesServer } from "../editor/test-socket";
import { setPlace, stopSenders, unsentRecords } from "../editor/unsent";
import { FakeNotesApi, makeNote } from "../fake-api";
import { NotesApp } from "../NotesApp";
import { writeDraft } from "./drafts";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";

configure({ asyncUtilTimeout: 8000 });
vi.setConfig({ testTimeout: 30_000 });

const PAGE = "pgaaaaaaaaaa";
let server: FakeNotesServer;

beforeEach(() => {
	installEditorDom();
	mockViewport(true);
	localStorage.clear();
	setPlace(undefined);
	server = new FakeNotesServer();
});
afterEach(() => {
	cleanup();
	stopSenders();
});

const readable = (text: Y.XmlText): string =>
	(text.toDelta() as { insert: unknown }[])
		.map((op) =>
			op.insert instanceof Y.XmlText ? readable(op.insert) : String(op.insert),
		)
		.join("");
const onServer = () =>
	readable(server.doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText));

function app(made: ReturnType<typeof fakeEntry>, pageId: string | null) {
	const entry = { ...made, pageId };
	const api = new FakeNotesApi([
		makeNote(DB_ID, { title: "Jobs", database: true }),
		...(pageId ? [makeNote(pageId, { entryOf: DB_ID })] : []),
	]);
	const db = new FakeNotesDbApi(
		{
			titleName: "Name",
			columns: [],
			views: [{ id: "viewaaaaaaaa", name: "Table", kind: "table" }],
			roles: {},
		},
		[entry],
	);
	api.db = db;
	api.status = () => new Promise(() => {});
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ToastProvider>
				<NotesApp api={api} createSocket={server.createSocket} noteId={DB_ID} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { db };
}

describe("the start of the app with a database open", () => {
	it("sends the kept text of an entry's page", async () => {
		// Typed before the reload, into this Notes.
		const doc = new Y.Doc();
		const block = new Y.XmlText();
		block.insert(0, "Kept before the reload");
		block.setAttribute("type", "p");
		doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText).insertEmbed(0, block);
		let binary = "";
		for (const byte of Y.encodeStateAsUpdate(doc))
			binary += String.fromCharCode(byte);
		const entry = fakeEntry("Order tiles", {}, "1");
		localStorage.setItem(
			`neo.notes.unsent.${PAGE}.old`,
			JSON.stringify({
				v: 2,
				databaseId: DB_ID,
				entryId: entry.id,
				place: "neod-one",
				base: [],
				update: btoa(binary),
				text: "Kept before the reload",
				at: 1,
			}),
		);
		app(entry, PAGE);
		await waitFor(() => expect(onServer()).toContain("Kept before the reload"));
		await waitFor(() => expect(unsentRecords(PAGE)).toEqual([]));
	});

	it("types the stored draft of an entry without a page", async () => {
		const entry = fakeEntry("Order tiles", {}, "1");
		setPlace("neod-one");
		writeDraft(entry.id, "A draft", DB_ID);
		setPlace(undefined);
		const { db } = app(entry, null);
		await waitFor(() =>
			expect(db.calls.map((call) => call.name)).toContain("openPage"),
		);
		await waitFor(() => expect(onServer()).toContain("A draft"));
	});
});
