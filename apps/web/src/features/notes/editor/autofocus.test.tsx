import { render, screen, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";

beforeEach(() => {
	installEditorDom();
	localStorage.clear();
	// A busy computer: the frame comes before React has drawn what the page's arrival asked for.
	vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
		run(0);
		return 0;
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
});

const text = () => screen.findByRole("textbox", { name: "Note text" });

function mount(props: { autoFocus?: boolean }) {
	const server = new FakeNotesServer();
	const ready = vi.fn((editor: PlateEditor) => editor);
	const view = render(
		<NoteEditor
			createSocket={server.createSocket}
			noteId="abcdefghij12"
			onEditorReady={ready}
			{...props}
		/>,
	);
	return { ready, view };
}

describe("the cursor in a page that was just made", () => {
	it("is put there once the page is drawn, however late", async () => {
		const { ready } = mount({ autoFocus: true });
		const box = await text();
		await waitFor(() => expect(document.activeElement).toBe(box));
		expect(ready).toHaveBeenCalledTimes(1);
	});

	it("is not taken from a field the person went to meanwhile", async () => {
		const field = document.createElement("input");
		document.body.append(field);
		field.focus();
		const { ready } = mount({ autoFocus: true });
		await text();
		await waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
		expect(document.activeElement).toBe(field);
		field.remove();
	});

	it("tells who waits for the editor only once it can be focused", async () => {
		const { ready } = mount({});
		await waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
		ready.mock.results[0]?.value.tf.focus({ edge: "startEditor" });
		await waitFor(async () =>
			expect(document.activeElement).toBe(await text()),
		);
	});
});
