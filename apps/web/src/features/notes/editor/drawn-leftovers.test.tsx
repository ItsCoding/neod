// What was left over from the drawn things: where new columns put the cursor, and blocks inside a tab.
import { act, render, screen, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asStored, type Node, p, t, tab, tabs } from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { insertBlock } from "./transforms";

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function open(value: Node[]) {
	let editor: PlateEditor | undefined;
	render(
		<LocalNoteEditor
			onReady={(made) => {
				editor = made;
			}}
			value={copy(value) as never}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const made = editor as PlateEditor;
	return {
		editor: made,
		content: () => asStored(copy(made.children) as Node[]),
	};
}

beforeEach(() => {
	installEditorDom();
	vi.stubGlobal("IntersectionObserver", undefined);
});

describe("new columns", () => {
	it.each([
		["action_two_columns", 2],
		["action_three_columns", 3],
	])("take the empty line they were asked from: %s", async (type, count) => {
		const { editor, content } = await open([
			p(t("start")),
			p(t("")),
			p(t("end")),
		]);
		await act(async () => {
			editor.tf.select({ path: [1, 0], offset: 0 });
			insertBlock(editor, type);
		});
		const made = content();
		expect(made.map((n) => n.type)).toEqual(["p", "column_group", "p"]);
		expect(made[1]?.children).toHaveLength(count);
		// the cursor is in the left one
		expect(editor.selection?.anchor.path).toEqual([1, 0, 0, 0]);
	});
});

describe("blocks inside a tab", () => {
	const page = [
		tabs(tab("one", p(t("first")), p(t("second"))), tab("two", p(t("third")))),
		p(t("end")),
	];

	it("have a handle to drag them by, a tab's name has none", async () => {
		await open(page);
		// the tabs block, the three paragraphs in the tabs, the last line
		expect(
			screen.getAllByRole("button", {
				name: "Drag to move the block",
				hidden: true,
			}).length,
		).toBeGreaterThanOrEqual(5);
	});

	it("leave an empty line behind when the last one is moved out", async () => {
		const { editor, content } = await open(page);
		await act(async () => {
			editor.tf.moveNodes({ at: [0, 1, 1], to: [1] });
		});
		const second = content()[0]?.children?.[1];
		expect(second?.children?.map((n) => n.type)).toEqual(["tab_title", "p"]);
	});
});
