// The empty line the editor adds below a page that ends with a picture: no undo takes it away, for what somebody types
// into it, on any device, would go with it.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import * as Y from "yjs";
import { NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";
import { stopSenders } from "./unsent";

beforeEach(() => {
	installEditorDom();
	localStorage.clear();
});
afterEach(() => {
	cleanup();
	stopSenders();
});

const element = (type: string, id: string, text: string) => {
	const block = new Y.XmlText();
	block.setAttribute("type", type);
	block.setAttribute("id", id);
	block.insert(0, text);
	return block;
};

it("is in no undo step, so what another device writes into it stays", async () => {
	const server = new FakeNotesServer();
	const content = server.doc.get("content", Y.XmlText);
	const picture = element("img", "line1", "");
	picture.setAttribute("url", "https://example.com/a.png");
	content.insertEmbed(0, element("p", "line0", "first"));
	content.insertEmbed(1, picture);
	let editor!: PlateEditor;
	render(
		<NoteEditor
			createSocket={server.createSocket}
			noteId="n00000000001"
			onEditorReady={(ready) => {
				editor = ready;
			}}
		/>,
	);
	await waitFor(() => expect(editor?.children).toHaveLength(3));
	const lines = () => content.toDelta() as { insert: Y.XmlText }[];
	await waitFor(() => expect(lines()).toHaveLength(3));
	const last = lines()[2]?.insert as Y.XmlText;
	act(() => last.insert(0, "from the phone"));
	await waitFor(() => expect(editor.api.string([2])).toBe("from the phone"));
	act(() => editor.undo());
	await waitFor(() => expect(lines()).toHaveLength(3));
	expect(last.toString()).toBe("from the phone");
	expect(editor.api.string([2])).toBe("from the phone");
});
