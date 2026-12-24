// The text typed for an entry's page before the page is there, with the real live editor: it leaves this browser only when
// the server is proven to have it, and it is typed once.

import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import {
	cleanup,
	configure,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { installEditorDom } from "../editor/test-dom";
import { FakeNotesServer } from "../editor/test-socket";
import { setPlace, stopSenders, unsentRecords } from "../editor/unsent";
import { readDraft, writeDraft } from "./drafts";
import { EntryPage } from "./EntryPage";

const DB = "dbaaaaaaaaaa";
const ENTRY = "enaaaaaaaaaa";
const PAGE = "pgaaaaaaaaaa";

// Room for a busy machine.
configure({ asyncUtilTimeout: 5000 });

let server: FakeNotesServer;

beforeEach(() => {
	installEditorDom();
	localStorage.clear();
	setPlace("neod-one");
	server = new FakeNotesServer();
});
afterEach(() => {
	cleanup();
	stopSenders();
	setPlace(undefined);
	vi.restoreAllMocks();
});

const page = (readOnly = false, key = "a") => (
	<EntryPage
		createSocket={server.createSocket}
		databaseId={DB}
		deleted={false}
		entryId={ENTRY}
		history={false}
		key={key}
		notify={() => {}}
		now={Date.now}
		onHistory={() => {}}
		onPagesChanged={() => {}}
		onPending={() => {}}
		online
		openPage={async () => PAGE}
		pageId={PAGE}
		pageTrashed={() => false}
		readOnly={readOnly}
		visible
	/>
);

const onServer = () =>
	server.doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText).toDelta().length === 0
		? ""
		: readable(server.doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText));
const readable = (text: Y.XmlText): string =>
	(text.toDelta() as { insert: unknown }[])
		.map((op) =>
			op.insert instanceof Y.XmlText ? readable(op.insert) : String(op.insert),
		)
		.join("");
const times = (all: string, part: string) => all.split(part).length - 1;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("a draft for an entry's page", () => {
	it("stays, and is said, where Notes may only be viewed", async () => {
		writeDraft(ENTRY, "Measure first", DB);
		server.viewOnly = true;
		render(page(true));
		// (where nothing can be changed, the page is no text box)
		await screen.findByLabelText("Note text", {}, { timeout: 5000 });
		await pause(300);
		expect(readDraft(ENTRY)).toBe("Measure first");
		expect(screen.getByText("Text on this device was not sent")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy text" })).toBeTruthy();
		expect(onServer()).toBe("");
	});

	it("is kept when the server drops it, although nothing said so", async () => {
		writeDraft(ENTRY, "Measure first", DB);
		server.viewOnly = true;
		render(page());
		await waitFor(() => expect(unsentRecords(PAGE)).toHaveLength(1));
		await pause(2500);
		expect(unsentRecords(PAGE)).toMatchObject([{ text: "Measure first" }]);
	});

	it("is typed once by two blocks of the same database", async () => {
		writeDraft(ENTRY, "Only once", DB);
		render(
			<>
				{page(false, "a")}
				{page(false, "b")}
			</>,
		);
		await waitFor(() => expect(onServer()).toContain("Only once"));
		await pause(1800);
		expect(times(onServer(), "Only once")).toBe(1);
		expect(readDraft(ENTRY)).toBe("");
		expect(unsentRecords(PAGE)).toEqual([]);
	});

	it("is typed once by two tabs with Web Locks", async () => {
		let queue = Promise.resolve();
		const request = vi.fn((_: string, run: () => void) => {
			queue = queue.then(run);
			return queue;
		});
		Object.defineProperty(navigator, "locks", {
			configurable: true,
			value: { request },
		});
		writeDraft(ENTRY, "Only once", DB);
		render(
			<>
				{page(false, "a")}
				{page(false, "b")}
			</>,
		);
		await waitFor(() => expect(onServer()).toContain("Only once"));
		await pause(300);
		expect(times(onServer(), "Only once")).toBe(1);
		expect(request).toHaveBeenCalled();
		Object.defineProperty(navigator, "locks", {
			configurable: true,
			value: undefined,
		});
	});

	it("waits for another tab's claim, and takes it over when that tab is gone", async () => {
		writeDraft(ENTRY, "Claimed", DB);
		localStorage.setItem(
			`neo.notes.draft-claim.${ENTRY}`,
			JSON.stringify({ tab: "gone", at: Date.now() - 4500 }),
		);
		render(page());
		await waitFor(() => expect(onServer()).toContain("Claimed"), {
			timeout: 4000,
		});
		expect(times(onServer(), "Claimed")).toBe(1);
	});

	it("is sent once by the next visit when the tab dies before it is sent", async () => {
		writeDraft(ENTRY, "Before the crash", DB);
		// The page is there; then the connection goes, so what is typed into the editor never leaves this tab.
		const open = server.receive.bind(server);
		let cut = false;
		server.receive = (socket, data) => {
			if (!cut || (data[0] === 0 && data[1] === 0)) open(socket, data);
		};
		cut = true;
		const first = render(page());
		await waitFor(() => expect(readDraft(ENTRY)).toBe(""));
		expect(unsentRecords(PAGE)).toMatchObject([{ text: "Before the crash" }]);
		first.unmount();
		stopSenders();
		cut = false;
		render(page());
		await waitFor(() => expect(onServer()).toContain("Before the crash"));
		await pause(1800);
		expect(times(onServer(), "Before the crash")).toBe(1);
		expect(unsentRecords(PAGE)).toEqual([]);
	});

	it("stays while a browser with a full storage waits for the server, and goes then", async () => {
		writeDraft(ENTRY, "Full up", DB);
		const real = Storage.prototype.setItem;
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
			this: Storage,
			key,
			value,
		) {
			if (key.startsWith("neo.notes.unsent."))
				throw new DOMException("full", "QuotaExceededError");
			real.call(this, key, value);
		});
		render(page());
		const kept = () =>
			localStorage.getItem(`neo.notes.entry-draft.${ENTRY}`) ?? "";
		await waitFor(() => expect(onServer()).toContain("Full up"));
		expect(kept()).toContain("Full up");
		await waitFor(() => expect(kept()).toBe(""), { timeout: 4000 });
		expect(times(onServer(), "Full up")).toBe(1);
	});

	it("of another neod at this address is neither shown nor typed", async () => {
		writeDraft(ENTRY, "Theirs", DB);
		setPlace("neod-two");
		render(page());
		await screen.findByRole(
			"textbox",
			{ name: "Note text" },
			{ timeout: 5000 },
		);
		await pause(300);
		expect(onServer()).toBe("");
		expect(screen.queryByDisplayValue("Theirs")).toBeNull();
	});
});
