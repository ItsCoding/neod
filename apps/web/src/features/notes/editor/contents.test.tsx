// The table of contents, the outline at the side, and going to a heading that is out of sight.
import { TogglePlugin } from "@platejs/toggle/react";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asStored, el, type Node, p, t, tab, tabs } from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import { headingsOf } from "./reveal";
import { installEditorDom } from "./test-dom";
import { withoutOwnIds } from "./test-ids";

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const h = (level: number, text: string) => el(`h${level}`, [t(text)]);
const toc = () => el("toc", [t("")], { neoVoid: true });

async function open(value: Node[], options: { readOnly?: boolean } = {}) {
	let editor: PlateEditor | undefined;
	let changes = 0;
	const { container } = render(
		<LocalNoteEditor
			onChange={() => {
				if (editor?.operations.some((o) => o.type !== "set_selection"))
					changes++;
			}}
			onReady={(made) => {
				editor = made;
			}}
			readOnly={options.readOnly}
			value={copy(value) as never}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const made = editor as PlateEditor;
	return {
		editor: made,
		container,
		changes: () => changes,
		content: () => asStored(copy(made.children) as Node[]),
	};
}

const block = () =>
	screen.getByRole("navigation", { name: "Table of contents" });
const outline = () =>
	screen.queryByRole("navigation", { name: "On this page" });
const entry = (nav: HTMLElement, name: string) =>
	within(nav).getByRole("button", { name });

beforeEach(() => {
	installEditorDom();
	Element.prototype.scrollIntoView = vi.fn();
});

const page = [
	toc(),
	h(1, "Garden"),
	el("callout", [h(2, "In a box")], { variant: "note" }),
	tabs(tab("First", p(t("x"))), tab("Second", h(3, "In a tab"))),
	el("toggle", [t("more")]),
	el("h2", [t("Folded away")], { indent: 1 }),
];

describe("the headings of a page", () => {
	it("are all of them, in order, also those in boxes, tabs and folded parts", async () => {
		const { editor } = await open(page);
		expect(headingsOf(editor).map((x) => [x.level, x.text])).toEqual([
			[1, "Garden"],
			[2, "In a box"],
			[3, "In a tab"],
			[2, "Folded away"],
		]);
	});

	it("are listed by the block and at the side, without a change to the page", async () => {
		const { content, changes } = await open(page);
		for (const nav of [block(), outline() as HTMLElement])
			expect(within(nav).getAllByRole("button")).toHaveLength(4);
		expect(changes()).toBe(0);
		expect(withoutOwnIds(content(), page)).toEqual(page);
	});

	it("follow what is typed", async () => {
		const { editor } = await open(page);
		await act(async () =>
			editor.tf.insertText("s", { at: { path: [1, 0], offset: 6 } }),
		);
		expect(entry(block(), "Gardens")).toBeTruthy();
	});

	it("is not shown at the side with fewer than two", async () => {
		await open([h(1, "Only"), p(t("x"))]);
		expect(outline()).toBeNull();
	});

	it("says what it is for while there are none", async () => {
		await open([toc()]);
		expect(block().textContent).toContain(
			"Headings of this page are listed here",
		);
	});
});

describe("a click on a heading in the list", () => {
	it.each([false, true])(
		"shows the tab it is in (only looking: %s)",
		async (readOnly) => {
			await open(page, { readOnly });
			const second = screen.getByRole("tab", { name: "Second" });
			expect(second.getAttribute("aria-selected")).toBe("false");
			await act(async () => fireEvent.click(entry(block(), "In a tab")));
			expect(second.getAttribute("aria-selected")).toBe("true");
			await waitFor(() =>
				expect(Element.prototype.scrollIntoView).toHaveBeenCalled(),
			);
		},
	);

	it.each([false, true])(
		"opens the folded box it is in (only looking: %s)",
		async (readOnly) => {
			const folded = el("callout", [h(2, "In a box")], { variant: "note" });
			folded.folded = true;
			const { changes } = await open([toc(), folded], { readOnly });
			const head = () => screen.getByRole("button", { name: /^Note/ });
			expect(head().getAttribute("aria-expanded")).toBe("false");
			await act(async () => fireEvent.click(entry(block(), "In a box")));
			expect(head().getAttribute("aria-expanded")).toBe("true");
			// opened to be seen, not stored
			expect(changes()).toBe(0);
		},
	);

	it("opens the fold-out it is under", async () => {
		const { editor } = await open(page);
		expect([...(editor.getOption(TogglePlugin, "openIds") ?? [])]).toEqual([]);
		await act(async () => fireEvent.click(entry(block(), "Folded away")));
		expect(editor.getOption(TogglePlugin, "openIds")?.size).toBe(1);
	});
});

it("answers that nothing is empty, as the editor itself does", async () => {
	const { editor } = await open([p(t("a"))]);
	expect(() => editor.api.isEmpty(null as never)).not.toThrow();
});
