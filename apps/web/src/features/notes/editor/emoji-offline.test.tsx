// The names of the emoji are a part of the app of their own: when it cannot be fetched, the list says so.
import { act, render, screen, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { expect, it, vi } from "vitest";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";

vi.mock("@emoji-mart/data/sets/15/native.json", () => {
	throw new Error("offline");
});

it("says in the list's place that the names are not there", async () => {
	installEditorDom();
	let editor: PlateEditor | undefined;
	render(
		<LocalNoteEditor
			onReady={(made) => {
				editor = made;
			}}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const made = editor as PlateEditor;
	await act(async () => made.tf.select(made.api.end([]) as never));
	for (const sign of ":seed") await act(async () => made.tf.insertText(sign));
	await waitFor(() =>
		expect(screen.getByRole("status", { name: "Emoji" }).textContent).toContain(
			"not loaded on this device",
		),
	);
	// what was typed stays, and it goes with the cursor
	expect(made.api.string([])).toBe(":seed");
	await act(async () => made.tf.insertText(" "));
	expect(screen.queryByRole("status", { name: "Emoji" })).toBeNull();
});
