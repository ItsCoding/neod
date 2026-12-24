// The browser keeps one list of undo steps for the whole document and hands the page's text an "undo" from a field
// beside it. jsdom has no such list: the events are made here, and e2e/tests/notes.spec.ts has the real browser.
import { act, render, screen } from "@testing-library/react";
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
		"reaches a note's text only while the keyboard is in it (%s)",
		async (type) => {
			const { one, two } = await twoEditors();
			focus(screen.getByRole("textbox", { name: "Beside" }));
			expect(refused(one, type)).toBe(true);
			expect(refused(two, type)).toBe(true);
			focus(screen.getByRole("button", { name: "Elsewhere" }));
			expect(refused(one, type)).toBe(true);
			// nowhere in particular, after something else
			act(() => (document.activeElement as HTMLElement).blur());
			expect(refused(one, type)).toBe(true);
			focus(one);
			expect(refused(one, type)).toBe(false);
			expect(refused(two, type)).toBe(true);
		},
	);

	it("reaches the text the keyboard was in last, when it is nowhere now", async () => {
		const { one, two } = await twoEditors();
		focus(one);
		// as after deleting selected blocks, or a click beside the page
		act(() => one.blur());
		expect(refused(one, "historyUndo")).toBe(false);
		expect(refused(two, "historyUndo")).toBe(true);
	});

	it("leaves a field its own, also one inside the note", async () => {
		const { one } = await twoEditors();
		const outside = screen.getByRole("textbox", { name: "Beside" });
		focus(outside);
		expect(refused(outside, "historyUndo")).toBe(false);
		// a picture's caption is such a field
		const caption = document.createElement("textarea");
		one.append(caption);
		focus(caption);
		expect(refused(caption, "historyUndo")).toBe(false);
		expect(refused(one, "historyUndo")).toBe(true);
		caption.remove();
	});
});
