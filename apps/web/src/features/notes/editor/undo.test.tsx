// The browser keeps one list of undo steps for the whole document and hands the page's text an "undo" from a field
// beside it. jsdom has no such list: the events are made here, and e2e/tests/notes.spec.ts has the real browser.
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it } from "vitest";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";

beforeEach(() => installEditorDom());

/** The event the browser sends before it undoes or redoes, sent to `target`: true when it was refused. */
function refused(target: Element, inputType: "historyUndo" | "historyRedo") {
	const event = new InputEvent("beforeinput", {
		inputType,
		bubbles: true,
		cancelable: true,
	});
	let reached = false;
	const see = () => {
		reached = true;
	};
	target.addEventListener("beforeinput", see);
	act(() => {
		target.dispatchEvent(event);
	});
	target.removeEventListener("beforeinput", see);
	// refused: cancelled for the browser, and never seen by the editor
	return !reached && event.defaultPrevented;
}

async function twoEditors() {
	render(
		<>
			<input aria-label="Beside" />
			<button type="button">Elsewhere</button>
			<LocalNoteEditor />
			<LocalNoteEditor />
		</>,
	);
	const [one, two] = await screen.findAllByRole("textbox", {
		name: "Note text",
	});
	if (!one || !two) throw new Error("two editors expected");
	return { one, two };
}

const focus = (element: HTMLElement) => act(() => element.focus());

describe("undo of the browser's own", () => {
	it.each(["historyUndo", "historyRedo"] as const)(
		"does not reach a note's text from a field or from another note (%s)",
		async (type) => {
			const { one, two } = await twoEditors();
			focus(one);
			focus(screen.getByRole("textbox", { name: "Beside" }));
			expect(refused(one, type)).toBe(true);
			expect(refused(two, type)).toBe(true);
			// ... also after the field was left for a button, or for nothing
			focus(screen.getByRole("button", { name: "Elsewhere" }));
			expect(refused(one, type)).toBe(true);
			act(() => (document.activeElement as HTMLElement).blur());
			expect(refused(one, type)).toBe(true);
			focus(one);
			expect(refused(one, type)).toBe(false);
			expect(refused(two, type)).toBe(true);
		},
	);

	it("reaches the note the keyboard was in last, after a button or a click on nothing", async () => {
		const { one, two } = await twoEditors();
		focus(two);
		focus(one);
		focus(screen.getByRole("button", { name: "Elsewhere" }));
		expect(refused(one, "historyUndo")).toBe(false);
		expect(refused(two, "historyUndo")).toBe(true);
		act(() => (document.activeElement as HTMLElement).blur());
		expect(refused(one, "historyUndo")).toBe(false);
		expect(refused(two, "historyUndo")).toBe(true);
	});

	it("answers the keys from a button for the note that had the keyboard last, and only for it", async () => {
		const editors: PlateEditor[] = [];
		const ready = (editor: PlateEditor) => {
			if (!editors.includes(editor)) editors.push(editor);
		};
		render(
			<>
				<input aria-label="Beside" />
				<button type="button">Elsewhere</button>
				<LocalNoteEditor onReady={ready} />
				<LocalNoteEditor onReady={ready} />
			</>,
		);
		const texts = await screen.findAllByRole("textbox", { name: "Note text" });
		await waitFor(() => expect(editors).toHaveLength(2));
		editors.forEach((editor, at) => {
			focus(texts[at] as HTMLElement);
			act(() =>
				editor.tf.insertText("typed", { at: { path: [0, 0], offset: 0 } }),
			);
		});
		const held = () => editors.map((editor) => editor.api.string([]));
		const button = screen.getByRole("button", { name: "Elsewhere" });
		const press = (on: Element, shiftKey = false) =>
			act(() => {
				fireEvent.keyDown(on, {
					key: shiftKey ? "Z" : "z",
					code: "KeyZ",
					keyCode: 90,
					ctrlKey: true,
					shiftKey,
				});
			});
		focus(button);
		press(button);
		expect(held()).toEqual(["typed", ""]);
		press(button, true);
		expect(held()).toEqual(["typed", "typed"]);
		// after a field the keys are nobody's
		const field = screen.getByRole("textbox", { name: "Beside" });
		focus(field);
		focus(button);
		press(button);
		expect(held()).toEqual(["typed", "typed"]);
	});

	it("leaves a field its own, also one inside the note", async () => {
		const { one } = await twoEditors();
		const outside = screen.getByRole("textbox", { name: "Beside" });
		focus(outside);
		expect(refused(outside, "historyUndo")).toBe(false);
		// a picture's caption is such a field
		focus(one);
		const caption = document.createElement("textarea");
		one.append(caption);
		focus(caption);
		expect(refused(caption, "historyUndo")).toBe(false);
		expect(refused(one, "historyUndo")).toBe(true);
		caption.remove();
	});
});
