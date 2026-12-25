import type { NoteNode } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
	createKeeper,
	setNoChanges,
	setPlace,
	unsentRecords,
} from "./editor/unsent";
import { makeNote } from "./fake-api";
import { UnsentNotice } from "./UnsentNotice";

const copied = vi.hoisted(() => ({ text: [] as string[], works: true }));
vi.mock("@/lib/hooks", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/hooks")>()),
	copyText: async (text: string) => {
		copied.text.push(text);
		return copied.works;
	},
}));

const NOTE = "n00000000001";

function keep(words: string, refused = false) {
	const doc = new Y.Doc();
	const block = new Y.XmlText();
	block.insert(0, words);
	const keeper = createKeeper(doc, NOTE);
	doc.on("update", () => keeper.typed());
	doc.get("content", Y.XmlText).insertEmbed(0, block);
	keeper.flush();
	if (refused) keeper.refused();
}

const page = (over: Partial<NoteNode> = {}) =>
	makeNote(NOTE, { title: "Shopping", ...over });

const show = (nodes: NoteNode[], readOnly = false, treeAt = Date.now() + 1) =>
	render(<UnsentNotice nodes={nodes} readOnly={readOnly} treeAt={treeAt} />, {
		wrapper: ({ children }) => (
			<QueryClientProvider client={new QueryClient()}>
				{children}
			</QueryClientProvider>
		),
	});

beforeEach(() => {
	localStorage.clear();
	setPlace("neod-one");
	copied.text = [];
	copied.works = true;
});

describe("the notice about text that could not be sent", () => {
	it("says nothing for a page that is there and takes it", () => {
		keep("milk");
		const view = show([page()]);
		expect(view.container.textContent).toBe("");
	});

	it("says that the page is in the trash, and copies the text", async () => {
		keep("milk");
		show([page({ trashedAt: 1 })]);
		expect(screen.getByText(/“Shopping” is in the trash/)).toBeTruthy();
		expect(screen.getByText(/milk/)).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Copy text" }));
		expect(copied.text).toEqual(["milk"]);
		expect(unsentRecords(NOTE)).toHaveLength(1);
	});

	it("shows the text to copy by hand when the browser has no clipboard", async () => {
		keep("milk");
		copied.works = false;
		show([page({ trashedAt: 1 })]);
		await userEvent.click(screen.getByRole("button", { name: "Copy text" }));
		const box = await screen.findByRole("textbox", { name: "Unsent text" });
		expect((box as HTMLTextAreaElement).value).toBe("milk");
	});

	it("says that the page was deleted, only once the tree is newer than the text", () => {
		keep("milk");
		const early = show([], false, 1);
		expect(early.container.textContent).toBe("");
		early.unmount();
		show([]);
		expect(screen.getByText(/has been deleted/)).toBeTruthy();
	});

	it("says it to who may only view now, and for what the server refused", () => {
		keep("milk");
		const view = show([page()], true);
		expect(screen.getByText(/only view/)).toBeTruthy();
		view.unmount();
		localStorage.clear();
		keep("huge", true);
		show([page()]);
		expect(screen.getByText(/too large/)).toBeTruthy();
	});

	it("shows what the server does not take from this window right now", () => {
		keep("milk");
		setNoChanges(NOTE, true);
		show([page()]);
		expect(screen.getByText(/only view/)).toBeTruthy();
		act(() => setNoChanges(NOTE, false));
		expect(screen.queryByText(/only view/)).toBeNull();
	});

	it("drops it only after a question", async () => {
		keep("milk");
		const view = show([page({ trashedAt: 1 })]);
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		const dialog = await screen.findByRole("dialog");
		expect(unsentRecords(NOTE)).toHaveLength(1);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Discard text" }),
		);
		expect(unsentRecords(NOTE)).toHaveLength(0);
		expect(view.container.textContent).toBe("");
	});
});
