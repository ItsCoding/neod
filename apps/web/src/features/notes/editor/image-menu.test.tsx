// The entries of a picture: in the block menu (right click), in the picture's toolbar and in the sheet of a long press.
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
		name: "boat.jpg",
		children: [{ text: "" }],
	},
	{ type: "p", id: "c", children: [{ text: "After" }] },
];

const ENTRIES = ["Copy image", "Download", "Open large"];

// jsdom says it is a touch device (it has `ontouchstart`), where the block menu is off.
const touch = vi.hoisted(() => ({ value: false }));
vi.mock("./use-is-touch-device", () => ({
	useIsTouchDevice: () => touch.value,
}));

beforeEach(() => {
	installEditorDom();
	touch.value = false;
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function mount(readOnly = false) {
	let editor!: PlateEditor;
	const view = render(
		<LocalNoteEditor
			onReady={(e) => {
				editor = e;
			}}
			readOnly={readOnly}
			value={VALUE}
		/>,
	);
	await waitFor(() => expect(editor).toBeTruthy());
	const img = () => document.querySelector(`img[src="${URL_}"]`) as Element;
	await waitFor(() => expect(img()).toBeTruthy());
	return { editor, img, ...view };
}

describe("the menu of a picture", () => {
	it("right click: the picture's entries come first, the block's stay below", async () => {
		const { img } = await mount();
		fireEvent.contextMenu(img(), { button: 2, clientX: 10, clientY: 10 });
		const menu = await screen.findByRole("menu");
		const items = within(menu)
			.getAllByRole("menuitem")
			.map((i) => i.textContent);
		expect(items.slice(0, 3)).toEqual(ENTRIES);
		expect(items).toContain("Delete");
		expect(items).toContain("Duplicate");
	});

	it("right click on text has none of them", async () => {
		await mount();
		fireEvent.contextMenu(screen.getByText("Before"), { button: 2 });
		const menu = await screen.findByRole("menu");
		expect(within(menu).queryByText("Copy image")).toBeNull();
	});

	it("the menu key with the picture selected opens the same menu", async () => {
		const { editor } = await mount();
		act(() => {
			editor.tf.select({ path: [1, 0], offset: 0 });
		});
		fireEvent.contextMenu(screen.getByRole("textbox", { name: "Note text" }), {
			button: 0,
		});
		const menu = await screen.findByRole("menu");
		expect(within(menu).getByText("Copy image")).toBeTruthy();
	});

	it("a read-only page leaves the browser's own menu on a picture", async () => {
		const { img } = await mount(true);
		// not prevented: the browser shows its own
		expect(fireEvent.contextMenu(img(), { button: 2 })).toBe(true);
		expect(screen.queryByRole("menu")).toBeNull();
	});

	it("the picture's toolbar has the three as buttons with names", async () => {
		const { editor } = await mount();
		act(() => {
			editor.tf.focus();
			editor.tf.select({ path: [1, 0], offset: 0 });
		});
		for (const name of ENTRIES) {
			expect(await screen.findByRole("button", { name })).toBeTruthy();
		}
	});

	it("Tab on a selected picture goes into its toolbar, Escape goes back", async () => {
		const { editor } = await mount();
		const box = screen.getByRole("textbox", { name: "Note text" });
		act(() => {
			editor.tf.focus();
			editor.tf.select({ path: [1, 0], offset: 0 });
		});
		const first = await screen.findByRole("button", { name: "Copy image" });
		// prevented: the editor does not indent the picture
		expect(fireEvent.keyDown(box, { key: "Tab" })).toBe(false);
		expect(document.activeElement).toBe(first);
		expect((editor.children[1] as { indent?: number }).indent).toBeUndefined();
		fireEvent.keyDown(first, { key: "Escape" });
		await waitFor(() => expect(document.activeElement).not.toBe(first));
	});

	it("a long press with a finger opens a sheet with the three entries", async () => {
		const { img } = await mount();
		fireEvent.pointerDown(img(), {
			pointerType: "touch",
			clientX: 5,
			clientY: 5,
		});
		const sheet = await screen.findByRole("menu", undefined, { timeout: 2000 });
		for (const name of ENTRIES) {
			expect(within(sheet).getByText(name)).toBeTruthy();
		}
	});

	it("a finger that scrolls opens nothing", async () => {
		const { img } = await mount();
		fireEvent.pointerDown(img(), {
			pointerType: "touch",
			clientX: 5,
			clientY: 5,
		});
		fireEvent.pointerMove(img(), {
			pointerType: "touch",
			clientX: 5,
			clientY: 40,
		});
		await new Promise((resolve) => setTimeout(resolve, 650));
		expect(screen.queryByRole("menu")).toBeNull();
	});
});
