// Which block a right click is about, where blocks sit inside blocks.

import { BlockSelectionPlugin } from "@platejs/selection/react";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import type { Value } from "platejs";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";

const p = (id: string, text: string) => ({
	type: "p",
	id,
	children: [{ text }],
});

const VALUE: Value = [
	p("before", "Before"),
	{
		type: "table",
		id: "table",
		children: [
			{
				type: "tr",
				id: "row",
				children: [
					{
						type: "td",
						id: "cell",
						children: [p("first", "First line"), p("second", "Second line")],
					},
				],
			},
		],
	},
	{
		type: "column_group",
		id: "columns",
		children: [
			{
				type: "column",
				id: "column",
				width: "100%",
				children: [p("left", "In a column"), p("under", "Under it")],
			},
		],
	},
	{
		type: "callout",
		id: "callout",
		children: [p("called", "Called out"), p("also", "Also called out")],
	},
	p("after", "After"),
];

// jsdom says it is a touch device (it has `ontouchstart`), where the block menu is off.
const touch = vi.hoisted(() => ({ value: false }));
vi.mock("./use-is-touch-device", () => ({
	useIsTouchDevice: () => touch.value,
}));

beforeEach(() => {
	installEditorDom();
	touch.value = false;
});

async function mount() {
	let editor!: PlateEditor;
	render(
		<LocalNoteEditor
			onReady={(e) => {
				editor = e;
			}}
			value={VALUE}
		/>,
	);
	await screen.findByText("Second line");
	await waitFor(() => expect(editor).toBeTruthy());
	const selected = () => [
		...(editor.getOption(BlockSelectionPlugin, "selectedIds") ?? []),
	];
	/** True when the browser is left to show its own menu. */
	const rightClick = (text: string) =>
		fireEvent.contextMenu(screen.getByText(text), { button: 2 });
	const allText = () => JSON.stringify(editor.children);
	return { editor, selected, rightClick, allText };
}

const choose = async (entry: string) =>
	fireEvent.click(
		within(await screen.findByRole("menu")).getByRole("menuitem", {
			name: entry,
		}),
	);

describe("the block menu inside a block", () => {
	it.each([
		["Second line", "second", "First line"],
		["In a column", "left", "Under it"],
		["Also called out", "also", "Called out"],
	])("is about the line under the pointer (%s)", async (line, id, stays) => {
		const { selected, rightClick, allText } = await mount();
		rightClick(line);
		expect(selected()).toEqual([id]);
		await choose("Delete");
		await waitFor(() => expect(allText()).not.toContain(line));
		expect(allText()).toContain(stays);
	});

	it("duplicates that line, inside its cell", async () => {
		const { editor, rightClick } = await mount();
		rightClick("Second line");
		await choose("Duplicate");
		await waitFor(() =>
			expect(editor.api.node([1, 0, 0, 2])?.[0]).toMatchObject({
				children: [{ text: "Second line" }],
			}),
		);
		expect(editor.children).toHaveLength(VALUE.length);
	});

	it("keeps a selection of several that the line is part of", async () => {
		const { editor, selected, rightClick } = await mount();
		act(() =>
			editor
				.getApi(BlockSelectionPlugin)
				.blockSelection.set(["before", "second"]),
		);
		rightClick("Second line");
		expect(selected()).toEqual(["before", "second"]);
		// ... also a line inside a selected block
		act(() =>
			editor
				.getApi(BlockSelectionPlugin)
				.blockSelection.set(["before", "table"]),
		);
		rightClick("Second line");
		expect(selected()).toEqual(["before", "table"]);
	});

	it("leaves the browser's own menu in the line the cursor is in, and there only", async () => {
		const { editor, selected, rightClick } = await mount();
		act(() => editor.tf.select({ path: [1, 0, 0, 0, 0], offset: 2 }));
		expect(rightClick("First line")).toBe(true);
		expect(screen.queryByRole("menu")).toBeNull();
		// the other line of the same cell has the block menu
		expect(rightClick("Second line")).toBe(false);
		expect(selected()).toEqual(["second"]);
		expect(await screen.findByRole("menu")).toBeTruthy();
	});

	it("leaves the browser's own menu to the menu key in text", async () => {
		const { editor } = await mount();
		act(() => {
			editor.tf.focus();
			editor.tf.select({ path: [0, 0], offset: 2 });
		});
		const text = screen.getByRole("textbox", { name: "Note text" });
		expect(fireEvent.contextMenu(text, { button: 0 })).toBe(true);
		expect(screen.queryByRole("menu")).toBeNull();
	});

	it("a long press with a finger selects the line, not all around it", async () => {
		touch.value = true;
		const { selected, rightClick } = await mount();
		rightClick("Second line");
		expect(selected()).toEqual(["second"]);
	});
});

describe("the block menu's colour and alignment", () => {
	it("colours and aligns the line it is about", async () => {
		const { editor, rightClick } = await mount();
		const submenu = (name: string) =>
			fireEvent.keyDown(
				within(screen.getByRole("menu")).getByRole("menuitem", { name }),
				{ key: "ArrowRight" },
			);
		rightClick("Second line");
		await screen.findByRole("menu");
		submenu("Colour");
		fireEvent.click(
			await screen.findByRole("button", { name: "Background blue" }),
		);
		rightClick("Second line");
		await screen.findByRole("menu");
		submenu("Alignment");
		fireEvent.click(
			await screen.findByRole("menuitem", { name: "Align right" }),
		);
		await waitFor(() =>
			expect(editor.api.node([1, 0, 0, 1])?.[0]).toMatchObject({
				textBg: "blue",
				align: "right",
			}),
		);
	});
});
