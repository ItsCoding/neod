// The words a page loses before neod has confirmed them, through the real editor: slate-yjs writes into the document
// while it applies what came from the server, and a check that only looks at the document does not see that.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Backoff } from "./collab";
import { NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";
import { setPlace, stopSenders, unsentRecords } from "./unsent";

const NOTE = "n00000000001";
const FAST: Backoff = { initialMs: 20, maxMs: 50, jitter: 0 };

beforeEach(() => {
	installEditorDom();
	localStorage.clear();
	setPlace("neod-one");
});
afterEach(() => {
	cleanup();
	stopSenders();
	setPlace(undefined);
});

async function open(...lines: string[]) {
	const server = new FakeNotesServer();
	const content = server.doc.get("content", Y.XmlText);
	for (const [i, line] of lines.entries()) {
		const block = new Y.XmlText();
		block.setAttribute("type", "p");
		block.setAttribute("id", `line${i}`);
		block.insert(0, line);
		content.insertEmbed(i, block);
	}
	let editor!: PlateEditor;
	render(
		<NoteEditor
			backoff={FAST}
			createSocket={server.createSocket}
			noteId={NOTE}
			onEditorReady={(ready) => {
				editor = ready;
			}}
		/>,
	);
	await waitFor(() => expect(editor).toBeTruthy());
	return {
		server,
		editor,
		/** Typed at the end of a line, and in the document at once. */
		type(text: string, line: number) {
			act(() => {
				editor.tf.insertText(text, { at: editor.api.end([line]) });
				(
					editor as unknown as { flushLocalChanges(): void }
				).flushLocalChanges();
			});
		},
		/** Another device takes the last letter out of a line. */
		erase(line: number) {
			const delta = content.toDelta() as { insert: Y.XmlText }[];
			const block = delta[line]?.insert as Y.XmlText;
			act(() => block.delete(block.length - 1, 1));
		},
		/** Another device takes a line away. */
		remove(line: number) {
			act(() => content.delete(line, 1));
		},
	};
}

const lost = () => unsentRecords(NOTE).filter((record) => record.stale);

describe("text neod has not confirmed, in a line that another device removes", () => {
	it("is kept to be copied while the page is open", async () => {
		const page = await open("first", "second");
		page.type(" typed here", 1);
		page.remove(1);
		await waitFor(() => expect(lost()).toHaveLength(1));
		expect(lost()[0]?.text).toContain("typed here");
	});

	it("is kept to be copied when the line went while the page was offline", async () => {
		const page = await open("first", "second");
		page.server.reachable = false;
		act(() => page.server.dropAll());
		page.type(" typed here", 1);
		page.remove(1);
		page.server.reachable = true;
		await waitFor(() => expect(lost()).toHaveLength(1));
		expect(lost()[0]?.text).toContain("typed here");
	});

	it("says nothing when another line goes", async () => {
		const page = await open("first", "second", "third");
		page.type(" typed here", 1);
		page.remove(2);
		await waitFor(() => expect(page.editor.children).toHaveLength(2));
		expect(lost()).toEqual([]);
	});

	it("says nothing when another device edits the line that stays", async () => {
		const page = await open("first", "second");
		page.type(" typed here", 1);
		page.erase(1);
		await waitFor(() =>
			expect(page.editor.api.string([1])).toBe("second typed her"),
		);
		expect(lost()).toEqual([]);
	});

	it("says nothing about what neod had confirmed", async () => {
		const page = await open("first", "second");
		page.type(" typed here", 1);
		// the confirmation: the copy in this browser goes
		await waitFor(() => expect(unsentRecords(NOTE)).toEqual([]), {
			timeout: 5_000,
		});
		page.remove(1);
		await waitFor(() => expect(page.editor.children).toHaveLength(1));
		expect(lost()).toEqual([]);
	});

	/** A line of a check list that this device ticks, or not. */
	const tick = (page: Awaited<ReturnType<typeof open>>, line: number) =>
		act(() => {
			page.editor.tf.setNodes({ checked: true } as never, { at: [line] });
			(
				page.editor as unknown as { flushLocalChanges(): void }
			).flushLocalChanges();
		});

	it("is a tick too, made offline on a line that went meanwhile", async () => {
		const page = await open("first", "second");
		page.server.reachable = false;
		act(() => page.server.dropAll());
		tick(page, 1);
		page.remove(1);
		page.server.reachable = true;
		await waitFor(() => expect(lost()).toHaveLength(1));
		expect(lost()[0]?.text).toBe("Ticked: second");
	});

	it("says nothing of a tick on a line that stays", async () => {
		const page = await open("first", "second", "third");
		page.server.reachable = false;
		act(() => page.server.dropAll());
		tick(page, 1);
		page.remove(2);
		page.server.reachable = true;
		await waitFor(() => expect(unsentRecords(NOTE)).toEqual([]), {
			timeout: 5_000,
		});
	});

	it("is kept to be copied when the tick was made in a page closed before it was sent", async () => {
		const page = await open("first", "second");
		page.server.reachable = false;
		act(() => page.server.dropAll());
		tick(page, 1);
		await waitFor(() => expect(unsentRecords(NOTE)).toHaveLength(1));
		cleanup();
		page.remove(1);
		page.server.reachable = true;
		render(
			<NoteEditor
				backoff={FAST}
				createSocket={page.server.createSocket}
				noteId={NOTE}
			/>,
		);
		await waitFor(() => expect(lost()).toHaveLength(1));
		expect(lost()[0]?.text).toBe("Ticked: second");
	});
});
