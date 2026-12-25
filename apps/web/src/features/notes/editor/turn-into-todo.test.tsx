// "Turn into to-do list" in a page that is open against a server: what stands in the page after each order of events.

import { NOTES_CLOSE } from "@neo/shared";
import { BlockSelectionPlugin } from "@platejs/selection/react";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ToastProvider } from "@/components/ui/toast";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";
import { blockOf, readPage, writeBlocks } from "./test-y";
import type { ToastAction } from "./turn-into-todo";

// jsdom says it is a touch device, where the block menu is off.
vi.mock("./use-is-touch-device", () => ({ useIsTouchDevice: () => false }));

const p = (id: string, text: string, more: Record<string, unknown> = {}) => ({
	type: "p",
	id,
	children: [{ text }],
	...more,
});
const todo = (id: string, text: string, checked = false, listStart = 1) =>
	p(id, text, {
		listStyleType: "todo",
		indent: 1,
		checked,
		// as the editor numbers the lines of a list
		...(listStart > 1 ? { listStart } : {}),
	});

const PAGE = [
	{ type: "h2", id: "head", children: [{ text: "Before the frost" }] },
	todo("one", "Lift the dahlias", true),
	todo("two", "Wrap the fig", false, 2),
	todo("three", "Empty the water butt", false, 3),
	p("after", "After the list"),
];

type Said = { message: string; kind: string; action?: ToastAction };

beforeEach(() => installEditorDom());
afterEach(() => cleanup());

async function open(blocks: unknown[] = PAGE) {
	const server = new FakeNotesServer();
	const content = server.doc.get("content", Y.XmlText);
	writeBlocks(content, blocks);
	const api = new FakeNotesApi();
	const said: Said[] = [];
	const notify = (message: string, kind: string, action?: ToastAction) => {
		said.push({ message, kind, action });
	};
	let editor!: PlateEditor;
	const ready = (found: PlateEditor) => {
		editor = found;
	};
	const view = render(
		<ToastProvider>
			<NotesApiContext.Provider value={api}>
				<NoteEditor
					createSocket={server.createSocket}
					noteId="abcdefghij12"
					notify={notify}
					onEditorReady={ready}
					title="Garden"
				/>
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await waitFor(() => expect(editor).toBeTruthy());
	/** The server's page, as another device would read it. */
	const stored = () => readPage(content);
	/** What another device types: into the block at `at` of the server's page. */
	const elsewhere = (at: number, text: string) => {
		const delta = content.toDelta() as { insert: Y.XmlText }[];
		const block = delta[at]?.insert as Y.XmlText;
		act(() => block.insert(block.length, text));
	};
	return {
		server,
		content,
		api,
		db: api.db,
		said,
		editor,
		stored,
		elsewhere,
		view,
	};
}
type Page = Awaited<ReturnType<typeof open>>;

/** A right click on the line with this text, then the menu's entry. */
async function fromMenu(page: Page, text: string) {
	const line = await screen.findByText(text);
	act(() => {
		page.editor.getApi(BlockSelectionPlugin).blockSelection.clear();
	});
	fireEvent.contextMenu(line, { button: 2 });
	fireEvent.click(
		await screen.findByRole("menuitem", { name: /Turn into to-do list/ }),
	);
}

const types = (page: Page) =>
	(page.editor.children as { type: string }[]).map((b) => b.type);
const lines = (page: Page) =>
	page.editor.children.map((_, i) => page.editor.api.string([i]));

const made = (page: Page) =>
	waitFor(() => expect(types(page)).toContain("database"));

const saidOnce = (page: Page, pattern: RegExp) =>
	waitFor(() =>
		expect(page.said.map((s) => s.message).join("\n")).toMatch(pattern),
	);

/** Waits for the answer of a call to be held back until `answer` is called. */
function hold(page: Page) {
	const real = page.db.fromList.bind(page.db);
	let answer!: () => void;
	let fail!: (error: Error) => void;
	const gate = new Promise<void>((resolve, reject) => {
		answer = resolve;
		fail = reject;
	});
	let asked = false;
	page.db.fromList = async (input) => {
		asked = true;
		const result = await real(input);
		await gate;
		return result;
	};
	return {
		answer: () => act(async () => answer()),
		fail: (error: Error) => act(async () => fail(error)),
		asked: () => waitFor(() => expect(asked).toBe(true)),
		restore: () => {
			page.db.fromList = real;
		},
	};
}

describe("turning a check list into a to-do list", () => {
	it("makes the database first, then puts its block where the list stood", async () => {
		const page = await open();
		const held = hold(page);
		await fromMenu(page, "Wrap the fig");
		await held.asked();
		expect(page.stored()).toEqual(PAGE);
		expect(page.db.called("fromList")).toMatchObject([
			{
				source: "abcdefghij12",
				title: "Before the frost",
				items: [
					{ title: "Lift the dahlias", done: true },
					{ title: "Wrap the fig", done: false },
					{ title: "Empty the water butt", done: false },
				],
			},
		]);
		await held.answer();
		await made(page);
		expect(types(page)).toEqual(["h2", "database", "p"]);
		await waitFor(() => expect(page.stored()).toHaveLength(3));
		expect(page.stored()[1]).toMatchObject({
			databaseId: "list00000001",
			viewId: "viewaaaaaaaa",
		});
		await saidOnce(page, /Made the to-do list “Before the frost”/);
	});

	it("works with a server that ignores a question coming within a second", async () => {
		const page = await open();
		page.server.questionGapMs = 1000;
		await fromMenu(page, "Wrap the fig");
		await waitFor(() => expect(types(page)).toContain("database"), {
			timeout: 5000,
		});
		expect(page.said.map((s) => s.kind)).toEqual(["success"]);
	}, 10_000);

	it("takes the selected items only", async () => {
		const page = await open();
		await screen.findByText("Wrap the fig");
		act(() => {
			page.editor
				.getApi(BlockSelectionPlugin)
				.blockSelection.set(["two", "three"]);
		});
		fireEvent.contextMenu(screen.getByText("Wrap the fig"), { button: 2 });
		fireEvent.click(
			await screen.findByRole("menuitem", { name: /Turn into to-do list/ }),
		);
		await made(page);
		expect(types(page)).toEqual(["h2", "p", "database", "p"]);
		expect(lines(page)[1]).toBe("Lift the dahlias");
	});

	it("says how many lines it takes, and nothing for a line that is no check list", async () => {
		await open();
		fireEvent.contextMenu(await screen.findByText("Wrap the fig"), {
			button: 2,
		});
		expect(
			await screen.findByText(/Makes a database with these 3 lines/),
		).toBeTruthy();
		cleanup();
		const other = await open();
		fireEvent.contextMenu(await screen.findByText("After the list"), {
			button: 2,
		});
		await screen.findByRole("menuitem", { name: "Delete" });
		expect(
			screen.queryByRole("menuitem", { name: /Turn into to-do list/ }),
		).toBeNull();
		expect(other.db.calls).toEqual([]);
	});

	it.each([
		[
			"neod refuses",
			Object.assign(new Error("The disk is full."), { data: {} }),
			/The disk is full\. Nothing on this page was changed/,
		],
		[
			"no answer comes",
			new Error("fetch failed"),
			/No answer from neod\. Nothing on this page was changed\. A to-do list “Before the frost” may be in your notes already\. Try again/,
		],
	])(
		"leaves the page as it was when %s, and trying again makes one database",
		async (_, error, says) => {
			const page = await open();
			page.db.failNext.set("fromList", error);
			await fromMenu(page, "Wrap the fig");
			await saidOnce(page, says);
			expect(page.stored()).toEqual(PAGE);
			await fromMenu(page, "Wrap the fig");
			await made(page);
			const [first, second] = page.db.called<{ commandId: string }>("fromList");
			// after a refusal there is nothing to ask for again
			expect(first?.commandId === second?.commandId).toBe(!("data" in error));
			expect(page.db.lists.size).toBe(1);
		},
	);

	it("asks again with the same id when the answer was lost, so that one database is made", async () => {
		const page = await open();
		const real = page.db.fromList.bind(page.db);
		page.db.fromList = async (input) => {
			await real(input);
			page.db.fromList = real;
			throw new Error("fetch failed");
		};
		await fromMenu(page, "Wrap the fig");
		await saidOnce(page, /No answer/);
		await fromMenu(page, "Wrap the fig");
		await made(page);
		expect(page.db.lists.size).toBe(1);
	});

	it("after a lost answer and a changed list, puts the first one into the trash", async () => {
		const page = await open();
		const real = page.db.fromList.bind(page.db);
		page.db.fromList = async (input) => {
			await real(input);
			page.db.fromList = real;
			throw new Error("fetch failed");
		};
		await fromMenu(page, "Wrap the fig");
		await saidOnce(page, /No answer/);
		page.elsewhere(2, " tonight");
		await fromMenu(page, "Wrap the fig tonight");
		await made(page);
		expect([...page.db.lists.values()].map((l) => l.trashed)).toEqual([
			true,
			false,
		]);
	});

	it.each([
		[
			"in an item",
			(page: Page) => page.elsewhere(2, " tonight"),
			"Wrap the fig tonight",
		],
		[
			"as a new item at the end",
			(page: Page) =>
				act(() => {
					page.content.insertEmbed(4, blockOf(todo("four", "Sweep")));
				}),
			"Sweep",
		],
		[
			"as a line under an item",
			(page: Page) =>
				act(() => {
					page.content.insertEmbed(
						2,
						blockOf(
							p("under", "with fleece", { listStyleType: "todo", indent: 2 }),
						),
					);
				}),
			"with fleece",
		],
	])(
		"replaces nothing when another device types %s meanwhile",
		async (_, type, typed) => {
			const page = await open();
			const held = hold(page);
			await fromMenu(page, "Wrap the fig");
			await held.asked();
			type(page);
			const before = page.stored();
			await held.answer();
			await saidOnce(
				page,
				/changed meanwhile, so nothing was replaced\. The new to-do list went into the trash/,
			);
			expect(page.stored()).toEqual(before);
			expect(lines(page)).toContain(typed);
			expect([...page.db.lists.values()][0]?.trashed).toBe(true);
			// the offer to do it again
			held.restore();
			const again = page.said.find((s) => s.action?.label === "Try again");
			await act(async () => again?.action?.onClick());
			await made(page);
			expect(
				page.db.called<{ items: unknown[] }>("fromList").at(-1)?.items.length,
			).toBeGreaterThanOrEqual(3);
			expect(
				[...page.db.lists.values()].filter((l) => !l.trashed),
			).toHaveLength(1);
		},
	);

	it("replaces the list when another device types outside it meanwhile", async () => {
		const page = await open();
		const held = hold(page);
		await fromMenu(page, "Wrap the fig");
		await held.asked();
		page.elsewhere(4, " and more");
		await held.answer();
		await made(page);
		expect(lines(page)).toContain("After the list and more");
	});

	it("starts nothing without a connection", async () => {
		const page = await open();
		page.server.reachable = false;
		act(() => page.server.dropAll());
		await fromMenu(page, "Wrap the fig");
		await saidOnce(page, /no connection to neod, so nothing was changed/);
		expect(page.db.calls).toEqual([]);
	});

	it("replaces nothing when the connection goes while the database is made", async () => {
		const page = await open();
		const held = hold(page);
		await fromMenu(page, "Wrap the fig");
		await held.asked();
		page.server.reachable = false;
		act(() => page.server.dropAll());
		await held.answer();
		await saidOnce(
			page,
			/connection was lost, so nothing on this page was changed\. The to-do list “Before the frost” is in your notes already/,
		);
		expect(types(page)).not.toContain("database");
	});

	it("says that the page went to the trash while the database was made", async () => {
		const page = await open();
		const held = hold(page);
		await fromMenu(page, "Wrap the fig");
		await held.asked();
		act(() => page.server.dropAll(NOTES_CLOSE.GONE));
		await held.answer();
		await saidOnce(
			page,
			/page went to the trash .* The new to-do list went into the trash/,
		);
		expect([...page.db.lists.values()][0]?.trashed).toBe(true);
	});

	it("says that a list too large for one request is too large", async () => {
		const long = "x".repeat(20_000);
		const page = await open(
			Array.from({ length: 50 }, (_, i) =>
				todo(`i${i}`, `${i} ${long}`, false, i + 1),
			),
		);
		await fromMenu(page, `0 ${long}`);
		await saidOnce(page, /too large to turn in one go\. Select fewer lines/);
		expect(page.db.calls).toEqual([]);
	}, 20_000);

	it("never shows what a check of neod's says about the request", async () => {
		const page = await open();
		page.db.failNext.set(
			"fromList",
			Object.assign(new Error('[\n {\n "code": "invalid_format"'), {
				data: { code: "BAD_REQUEST" },
			}),
		);
		await fromMenu(page, "Wrap the fig");
		await saidOnce(page, /neod did not accept this list/);
		expect(page.said.map((s) => s.message).join()).not.toMatch(
			/invalid_format/,
		);
		expect(page.stored()).toEqual(PAGE);
	});

	it("tries again on the same lines, wherever they are by then", async () => {
		const page = await open();
		const held = hold(page);
		await fromMenu(page, "Wrap the fig");
		await held.asked();
		page.elsewhere(2, " tonight");
		await held.answer();
		await saidOnce(page, /changed meanwhile/);
		held.restore();
		act(() => {
			page.content.insertEmbed(0, blockOf(p("new1", "Written on top")));
			page.content.insertEmbed(0, blockOf(p("new2", "And this")));
		});
		const again = page.said.find((s) => s.action?.label === "Try again");
		await act(async () => again?.action?.onClick());
		await made(page);
		expect(types(page)).toEqual(["p", "p", "h2", "database", "p"]);
	});

	it("replaces nothing when the page is left while the database is made", async () => {
		const page = await open();
		const held = hold(page);
		await fromMenu(page, "Wrap the fig");
		await held.asked();
		page.view.unmount();
		await held.answer();
		await saidOnce(
			page,
			/page was closed before .* The new to-do list went into the trash/,
		);
		expect([...page.db.lists.values()][0]?.trashed).toBe(true);
		expect(page.stored()).toEqual(PAGE);
	});

	it("says why a list in a table cannot be turned", async () => {
		const page = await open([
			{
				type: "table",
				id: "table",
				children: [
					{
						type: "tr",
						id: "row",
						children: [
							{ type: "td", id: "cell", children: [todo("in", "In a cell")] },
						],
					},
				],
			},
			p("after", "After"),
		]);
		await fromMenu(page, "In a cell");
		await saidOnce(page, /table or in columns/);
		expect(page.db.calls).toEqual([]);
	});
});

describe("undo and redo of a turn", () => {
	async function turned() {
		const page = await open();
		await fromMenu(page, "Wrap the fig");
		await made(page);
		await waitFor(() => expect(page.stored()).toHaveLength(3));
		return page;
	}
	const undo = (page: Page) => act(async () => page.editor.undo());
	const redo = (page: Page) => act(async () => page.editor.redo());
	const list = (page: Page) => [...page.db.lists.values()][0];

	/** Redo never turns: what is on the page and in the trash stays so. */
	async function redoLeavesTheList(page: Page) {
		await redo(page);
		await redo(page);
		expect(types(page)).not.toContain("database");
		expect(page.stored().filter((b) => b.type === "database")).toEqual([]);
	}

	it("brings the list back exactly and puts the database into the trash, and redo does not turn it again", async () => {
		const page = await turned();
		await undo(page);
		expect(page.stored()).toEqual(PAGE);
		await waitFor(() => expect(list(page)?.trashed).toBe(true));
		await redoLeavesTheList(page);
		expect(page.stored()).toEqual(PAGE);
		expect(list(page)?.trashed).toBe(true);
	});

	it("still redoes what was done after the turn and undone before it", async () => {
		const page = await turned();
		act(() => {
			page.editor.tf.insertText("!", { at: page.editor.api.end([2]) });
		});
		await undo(page);
		await undo(page);
		expect(page.stored()).toEqual(PAGE);
		await redo(page);
		expect(lines(page)).toContain("After the list!");
		await redoLeavesTheList(page);
	});

	it("is a step of its own: what was typed just before stays", async () => {
		const page = await open();
		await screen.findByText("After the list");
		act(() => {
			page.editor.tf.insertText("!", { at: page.editor.api.end([4]) });
		});
		await fromMenu(page, "Wrap the fig");
		await made(page);
		await undo(page);
		expect(lines(page)).toContain("After the list!");
		expect(lines(page)).toContain("Wrap the fig");
	});

	it("keeps a database that was changed since, and says so", async () => {
		const page = await turned();
		const changed = list(page);
		if (changed) changed.stamp = "changed";
		await undo(page);
		expect(page.stored()).toEqual(PAGE);
		await saidOnce(page, /was changed since, so it was kept/);
		expect(list(page)?.trashed).toBe(false);
		await redoLeavesTheList(page);
	});

	it("keeps the database when another device moved its block, so that the undo cannot take it", async () => {
		const page = await turned();
		const delta = page.content.toDelta() as { insert: Y.XmlText }[];
		const block = delta[1]?.insert as Y.XmlText;
		const moved = { ...block.getAttributes(), children: [{ text: "" }] };
		act(() => {
			page.content.doc?.transact(() => {
				page.content.delete(1, 1);
				page.content.insertEmbed(1, blockOf(moved));
			});
		});
		await undo(page);
		expect(types(page)).toContain("database");
		expect(lines(page)).toContain("Wrap the fig");
		await saidOnce(page, /is still in the page, so it was kept/);
		expect(page.db.called("discardList")).toEqual([]);
		await redo(page);
		expect(types(page).filter((t) => t === "database")).toHaveLength(1);
	});

	it("leaves the line below the block, with what another device typed into it", async () => {
		const page = await open(PAGE.slice(0, 4));
		await fromMenu(page, "Wrap the fig");
		await made(page);
		await waitFor(() => expect(page.stored()).toHaveLength(3));
		page.elsewhere(2, "Buy more fleece");
		await undo(page);
		expect(lines(page)).toContain("Buy more fleece");
		expect(lines(page)).toContain("Wrap the fig");
	});

	it("never takes the line it made below the block away again", async () => {
		const page = await open(PAGE.slice(0, 4));
		await fromMenu(page, "Wrap the fig");
		await made(page);
		await waitFor(() => expect(page.stored()).toHaveLength(3));
		page.elsewhere(2, "Buy more fleece");
		await undo(page);
		await undo(page);
		expect(lines(page)).toContain("Buy more fleece");
		expect(lines(page)).toContain("Wrap the fig");
	});

	it("does not reach the list by redoing something that was done before it", async () => {
		const page = await open();
		await screen.findByText("After the list");
		act(() => {
			const end = page.editor.api.end([4]) as {
				path: number[];
				offset: number;
			};
			page.editor.tf.delete({
				at: { anchor: { ...end, offset: end.offset - 1 }, focus: end },
			});
		});
		await fromMenu(page, "Wrap the fig");
		await made(page);
		await undo(page);
		await undo(page);
		// the other device deletes the same letter: doing that step again is nothing, and Yjs goes on to the turn
		const delta = page.content.toDelta() as { insert: Y.XmlText }[];
		const last = delta[4]?.insert as Y.XmlText;
		act(() => last.delete(last.length - 1, 1));
		page.elsewhere(2, " tonight");
		await redo(page);
		expect(types(page)).not.toContain("database");
		expect(lines(page)).toContain("Wrap the fig tonight");
	});

	it("is what the Undo of the message does, until something else was done", async () => {
		const page = await turned();
		const action = page.said.find((s) => s.action?.label === "Undo")?.action;
		act(() => {
			page.editor.tf.insertText("!", { at: page.editor.api.end([2]) });
		});
		await act(async () => action?.onClick());
		await saidOnce(page, /Something was changed since/);
		expect(types(page)).toContain("database");
		await undo(page);
		await act(async () => action?.onClick());
		expect(page.stored()).toEqual(PAGE);
	});

	it("says so when the page was left, and keeps the database", async () => {
		const page = await turned();
		const action = page.said.find((s) => s.action?.label === "Undo")?.action;
		page.view.unmount();
		await act(async () => action?.onClick());
		await saidOnce(page, /page was closed since/i);
		expect(page.db.called("discardList")).toEqual([]);
		expect(list(page)?.trashed).toBe(false);
		expect(page.stored()).toHaveLength(3);
	});

	it("says when the database could not be moved to the trash", async () => {
		const page = await turned();
		page.db.failNext.set("discardList", new Error("fetch failed"));
		await undo(page);
		expect(page.stored()).toEqual(PAGE);
		await saidOnce(page, /could not be moved to the trash/);
	});
});
