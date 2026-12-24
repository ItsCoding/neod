import { render, screen, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it } from "vitest";
import { LocalNoteEditor } from "../editor/Editor";
import { installEditorDom } from "../editor/test-dom";
import { typeInto } from "./draft-editor";
import { clearDraft, readDraft, writeDraft } from "./drafts";

beforeEach(() => {
	installEditorDom();
	localStorage.clear();
});

async function mount(value?: { type: string; children: { text: string }[] }[]) {
	let editor: PlateEditor | undefined;
	render(
		<LocalNoteEditor
			onReady={(e) => {
				editor = e;
			}}
			value={value}
		/>,
	);
	await screen.findByRole("textbox", { name: "Note text" });
	await waitFor(() => expect(editor).toBeTruthy());
	return editor as PlateEditor;
}

const lines = (editor: PlateEditor) =>
	editor.children.map((_, i) => editor.api.string([i]));

describe("what was typed before the page was there", () => {
	it("is kept in this browser until it is in the page", () => {
		expect(readDraft("entry1")).toBe("");
		writeDraft("entry1", "Measure first", "database1");
		expect(readDraft("entry1")).toBe("Measure first");
		expect(readDraft("entry2")).toBe("");
		clearDraft("entry1");
		expect(readDraft("entry1")).toBe("");
	});

	it("fills an empty page, one paragraph per line", async () => {
		const editor = await mount();
		typeInto(editor, "Measure first\n\nThen order");
		expect(lines(editor)).toEqual(["Measure first", "", "Then order"]);
	});

	it("goes after what another device has written meanwhile", async () => {
		const editor = await mount([
			{ type: "p", children: [{ text: "From the phone" }] },
		]);
		typeInto(editor, "From the desk");
		expect(lines(editor)).toEqual(["From the phone", "From the desk"]);
	});
});
