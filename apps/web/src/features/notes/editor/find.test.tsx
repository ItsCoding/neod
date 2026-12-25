// Searching in the page and replacing, also in what is out of sight.
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	asStored,
	el,
	formula,
	type Node,
	p,
	t,
	tab,
	tabs,
} from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import { findMatches } from "./find";
import { installEditorDom } from "./test-dom";
import { withoutOwnIds } from "./test-ids";

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const page: Node[] = [
	p(
		t("Bean "),
		{ text: "be", bold: true },
		t("ans and a "),
		el("a", [t("bean")], { url: "https://example.com" }),
		t("."),
	),
	el("callout", [t("beans in a box")], { variant: "tip", folded: true }),
	tabs(tab("one", p(t("nothing"))), tab("two", p(t("beans in a tab")))),
	el("table", [el("tr", [el("td", [p(t("beans in a cell"))])])]),
	el("toggle", [t("more")]),
	el("p", [t("beans folded away")], { indent: 1 }),
	formula("beans"),
	p(t("a+b (a.b)")),
];
/** Matches of "bean" in the page above: three in the first line, one in each of the box, tab, cell and fold-out. */
const BEANS = 7;

async function open(
	value: Node[] = page,
	options: { readOnly?: boolean } = {},
) {
	let editor: PlateEditor | undefined;
	render(
		<LocalNoteEditor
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
		content: () => asStored(copy(made.children) as Node[]),
	};
}

const text = () => screen.getByRole("textbox", { name: "Note text" });
/** False when the key was taken from the browser. */
const ctrlF = (on: Element = text()) =>
	fireEvent.keyDown(on, { key: "f", ctrlKey: true });
const field = () =>
	screen.queryByRole("searchbox", { name: "Find in this page" });
const search = async (word: string) =>
	act(async () => {
		fireEvent.change(field() as HTMLElement, { target: { value: word } });
	});
const key = async (name: string, more: object = {}) =>
	act(async () => {
		fireEvent.keyDown(field() as HTMLElement, { key: name, ...more });
	});
const count = () => screen.getByTestId("find-count").textContent;
const marked = () => [...document.querySelectorAll("[data-find]")];
const current = () =>
	[...document.querySelectorAll('[data-find="current"]')]
		.map((n) => n.textContent)
		.join("");
const click = async (name: string) =>
	act(async () => {
		fireEvent.click(screen.getByRole("button", { name }));
	});

beforeEach(() => {
	installEditorDom();
	Element.prototype.scrollIntoView = vi.fn();
});

describe("matching", () => {
	it("finds across marks and links, in every block, and takes signs as they are", async () => {
		const { editor } = await open();
		expect(findMatches(editor, "bean")).toHaveLength(BEANS);
		expect(findMatches(editor, "BEANS AND A BEAN.")).toHaveLength(1);
		expect(findMatches(editor, "a.b")).toHaveLength(1);
		expect(findMatches(editor, "(a")).toHaveLength(1);
		expect(findMatches(editor, "")).toEqual([]);
		// not from one block into the next
		expect(findMatches(editor, "boxnothing")).toEqual([]);
	});
});

describe("the keys", () => {
	it("open the search only while the page has the keyboard", async () => {
		await open();
		expect(ctrlF(document.body)).toBe(true);
		expect(field()).toBeNull();
		await act(async () => expect(ctrlF()).toBe(false));
		expect(field()).not.toBeNull();
	});

	it("give the browser's search back after Escape, until the page is used again", async () => {
		await open();
		await act(async () => void ctrlF());
		await key("Escape");
		expect(field()).toBeNull();
		expect(ctrlF()).toBe(true);
		expect(field()).toBeNull();
		await act(async () => void fireEvent.pointerDown(text()));
		await act(async () => expect(ctrlF()).toBe(false));
		expect(field()).not.toBeNull();
	});
});

describe("searching", () => {
	it("counts, marks, and goes on and back, opening what hides a match", async () => {
		const { content } = await open();
		await act(async () => void ctrlF());
		await search("bean");
		expect(count()).toBe(`1 of ${BEANS}`);
		expect(current().toLowerCase()).toBe("bean");
		expect(marked().length).toBeGreaterThanOrEqual(BEANS);
		for (let n = 0; n < 3; n++) await key("Enter");
		expect(count()).toBe(`4 of ${BEANS}`);
		expect(
			screen
				.getByRole("button", { name: /^Tip/ })
				.getAttribute("aria-expanded"),
		).toBe("true");
		await click("Next match");
		expect(
			screen.getByRole("tab", { name: "two" }).getAttribute("aria-selected"),
		).toBe("true");
		await key("Enter", { shiftKey: true });
		expect(count()).toBe(`4 of ${BEANS}`);
		await click("Previous match");
		expect(count()).toBe(`3 of ${BEANS}`);
		// only looked at
		expect(withoutOwnIds(content(), page)).toEqual(page);
		await search("zz");
		expect(count()).toBe("No match");
		expect(marked()).toEqual([]);
	});

	it("takes its marks away when closed", async () => {
		await open();
		await act(async () => void ctrlF());
		await search("bean");
		await click("Close the search");
		expect(field()).toBeNull();
		expect(marked()).toEqual([]);
	});

	it("can be done by who may only look, without replacing", async () => {
		await open(page, { readOnly: true });
		await click("Find in page");
		await search("bean");
		expect(count()).toBe(`1 of ${BEANS}`);
		expect(screen.queryByRole("textbox", { name: "Replace with" })).toBeNull();
	});
});

describe("replacing", () => {
	const replaceWith = async (word: string) =>
		act(async () => {
			fireEvent.change(screen.getByRole("textbox", { name: "Replace with" }), {
				target: { value: word },
			});
		});

	it("changes the match that is shown and goes to the next", async () => {
		const { content } = await open();
		await act(async () => void ctrlF());
		await search("bean");
		await replaceWith("pea");
		await click("Replace");
		expect(content()[0]?.children?.[0]).toEqual(t("pea "));
		expect(count()).toBe(`1 of ${BEANS - 1}`);
	});

	it("changes all of them, keeping marks and links", async () => {
		const { editor, content } = await open();
		await act(async () => void ctrlF());
		await search("bean");
		await replaceWith("bean pod");
		await click("Replace all");
		expect(findMatches(editor, "bean pod")).toHaveLength(BEANS);
		expect(findMatches(editor, "bean")).toHaveLength(BEANS);
		const first = content()[0]?.children ?? [];
		expect(first[1]).toMatchObject({ bold: true });
		expect(first[1]?.text).toContain("bean pod");
		expect(first.find((n) => n.type === "a")?.children).toEqual([
			t("bean pod"),
		]);
		// a formula's source is not text of the page
		expect(content()[6]).toMatchObject(formula("beans"));
	});
});
