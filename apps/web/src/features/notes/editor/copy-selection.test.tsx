// Copying in the editor: what is on the clipboard after Slate and the pictures have written to it.
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { act, render, waitFor } from "@testing-library/react";
import type { Value } from "platejs";
import type { PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";

const URL_ = "/api/notes/files/abcdefghij12";

const VALUE: Value = [
	{ type: "p", id: "a", children: [{ text: "Before" }] },
	{
		type: "img",
		id: "b",
		url: URL_,
		name: "boat.png",
		children: [{ text: "" }],
	},
	{ type: "p", id: "c", children: [{ text: "After" }] },
];

beforeEach(() => {
	installEditorDom();
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => ({
			ok: true,
			headers: new Headers(),
			blob: async () => new Blob(["png"], { type: "image/png" }),
		})),
	);
});
afterEach(() => vi.unstubAllGlobals());

async function mount() {
	let editor!: PlateEditor;
	const notify = vi.fn();
	render(
		<LocalNoteEditor
			env={{ notify }}
			onReady={(e) => {
				editor = e;
			}}
			value={VALUE}
		/>,
	);
	await waitFor(() => expect(editor).toBeTruthy());
	return { editor, notify };
}

/** A clipboard event with a transfer object that keeps what is set, as a browser's does during `copy`. */
function copyEvent(target: Element, type: "copy" | "cut" = "copy") {
	const data = new Map<string, string>();
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "clipboardData", {
		value: {
			setData: (kind: string, value: string) => data.set(kind, value),
			getData: (kind: string) => data.get(kind) ?? "",
			clearData: () => data.clear(),
		},
	});
	act(() => {
		target.dispatchEvent(event);
	});
	return data;
}

const box = () => document.querySelector("[data-slate-editor]") as Element;

async function select(editor: PlateEditor, from: number, to: number) {
	act(() => {
		editor.tf.focus();
		editor.tf.select({
			anchor: editor.api.start([from]) as never,
			focus: editor.api.end([to]) as never,
		});
	});
}

/**
 * Copies until the picture's bytes are there (jsdom cannot draw a picture, so a copy before that has none). Not
 * `waitFor`: a copy changes the DOM (Slate adds an element for the clipboard), and `waitFor` would then copy again
 * without end.
 */
async function copyWithPicture(target: Element) {
	const end = Date.now() + 30_000;
	let data = copyEvent(target);
	while (!data.get("text/html")?.includes("<img") && Date.now() < end) {
		await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
		data = copyEvent(target);
	}
	return data;
}

describe("copying a selection with pictures", { timeout: 60_000 }, () => {
	it("puts the picture's bytes and its line on the clipboard", async () => {
		const { editor } = await mount();
		await select(editor, 0, 2);
		// fetched ahead, while it is selected
		await waitFor(() => expect(fetch).toHaveBeenCalledWith(URL_));
		const data = await copyWithPicture(box());
		expect(data.get("text/html")).toContain('src="data:image/png;base64,');
		expect(data.get("text/plain")).toBe("Before\n[Image: boat.png]\nAfter");
		expect(data.get("text/html")).toContain('data-neo-image-line="1"');
		expect(data.get("application/x-slate-fragment")).toBeTruthy();
	});

	it("leaves a selection without pictures exactly as Slate writes it", async () => {
		const { editor } = await mount();
		await select(editor, 0, 0);
		const data = copyEvent(box());
		expect(data.get("text/html")).toContain("data-slate-fragment");
		expect(data.get("text/html")).not.toContain("figure");
		expect(fetch).not.toHaveBeenCalled();
	});

	it("says how many pictures were left out", async () => {
		const { editor, notify } = await mount();
		await select(editor, 0, 2);
		// copied before the bytes are there, and jsdom has no picture to draw
		vi.mocked(fetch).mockImplementation(() => new Promise(() => {}));
		const data = copyEvent(box());
		await waitFor(() => expect(notify).toHaveBeenCalled());
		expect(data.get("text/plain")).toContain("[Image: boat.png]");
		expect(notify.mock.calls[0]?.[0]).toMatch(
			/1 picture was left out of the formatted text: not loaded yet/,
		);
	});

	it("copies selected blocks up to the page's empty last line", async () => {
		const { editor } = await mount();
		act(() => {
			editor.tf.insertNodes(
				{ type: "p", id: "d", children: [{ text: "" }] },
				{ at: [3] },
			);
		});
		act(() => {
			editor.setOption(
				BlockSelectionPlugin,
				"selectedIds",
				new Set(["a", "b", "c", "d"]),
			);
		});
		const input = await waitFor(() => {
			const found = document.querySelector(".slate-shadow-input");
			expect(found).toBeTruthy();
			return found as Element;
		});
		const data = await copyWithPicture(input);
		expect(data.get("text/plain")).toBe("Before\n[Image: boat.png]\nAfter\n");
		expect(data.get("text/html")).toContain('data-neo-image-line="1"');
	});

	it("a cut takes the pictures along too", async () => {
		const { editor } = await mount();
		await select(editor, 0, 2);
		// a cut cannot be tried again: copy until the bytes are there
		await copyWithPicture(box());
		const data = copyEvent(box(), "cut");
		expect(data.get("text/plain")).toBe("Before\n[Image: boat.png]\nAfter");
		expect(editor.api.string([])).toBe("");
	});
});
