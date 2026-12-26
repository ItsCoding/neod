import { MEMORY_PARAGRAPH_ELEMENT, type MemoryPageView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { KEYS } from "platejs";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoOverrideContext } from "@/components/shell/nav";
import {
	type MemoryNote,
	MemoryNoteContext,
} from "@/features/memory/pages/context";
import {
	fact,
	pageView,
	paragraph,
} from "@/features/memory/pages/test-fixtures";
import { collectCheckList } from "./check-list";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { setBlockType } from "./transforms";
import { ENTRIES } from "./ui/menu-entries";

vi.mock("@/features/memory/queries", async (original) => ({
	...(await original<typeof import("@/features/memory/queries")>()),
	useProjects: () => ({ data: [{ id: "pr", name: "neod" }] }),
}));

type Block = {
	type: string;
	from?: string;
	paragraph?: string;
	listStyleType?: string;
	children: { text?: string }[];
};

const WORDS = "Backups go to the share neod on the NAS.";
const ref = (id: string) => ({
	type: MEMORY_PARAGRAPH_ELEMENT,
	paragraph: id,
	children: [{ text: "" }],
});
const line = (text: string, more: object = {}) => ({
	type: "p",
	...more,
	children: [{ text }],
});

function open(
	value: object[],
	view: MemoryPageView = pageView(),
): { editor: PlateEditor; container: HTMLElement; went: string[] } {
	let editor: PlateEditor | undefined;
	const went: string[] = [];
	const note: MemoryNote = {
		kind: "page",
		view,
		right: () => {},
		changed: () => {},
		historyOpen: false,
		setHistory: () => {},
	};
	const { container } = render(
		<QueryClientProvider client={new QueryClient()}>
			<GoOverrideContext.Provider value={(href) => went.push(href)}>
				<MemoryNoteContext.Provider value={note}>
					<LocalNoteEditor
						value={structuredClone(value) as never}
						onReady={(made) => {
							editor = made;
						}}
					/>
				</MemoryNoteContext.Provider>
			</GoOverrideContext.Provider>
		</QueryClientProvider>,
	);
	return { editor: editor as PlateEditor, container, went };
}

const blocks = (editor: PlateEditor) => editor.children as unknown as Block[];
const textOf = (block: Block | undefined) =>
	block?.children.map((c) => c.text ?? "").join("");

beforeEach(() => installEditorDom());

describe("a page of Memory in the editor", () => {
	it("shows neod's paragraph, and the document keeps only its name", () => {
		const { editor, container } = open([ref("par-a")]);
		expect(container.querySelector(".mp-words")?.textContent).toContain(WORDS);
		expect(editor.api.isVoid(editor.children[0] as never)).toBe(true);
		expect(JSON.stringify(editor.children)).not.toContain("Backups");
		expect(screen.getByRole("button", { name: "History" })).toBeTruthy();
		expect(container.querySelector(".mp-note")?.textContent).toContain(
			"Written by neod",
		);
	});

	it("shows markup in a paragraph as characters", () => {
		const words = '<img src=x onerror="alert(1)"> [open](https://example.com)';
		const { container } = open(
			[ref("par-a")],
			pageView({ paragraphs: [paragraph({ text: words })] }),
		);
		expect(container.querySelector(".mp-words")?.textContent).toContain(words);
		expect(container.querySelector(".mp-words img")).toBeNull();
		expect(container.querySelector(".mp-words a")).toBeNull();
	});

	it("makes it the owner's with Edit, and undo gives it back", () => {
		const { editor } = open([ref("par-a")]);
		act(() => {
			fireEvent.click(
				screen.getByRole("button", { name: "Edit this paragraph" }),
			);
		});
		expect(blocks(editor)[0]).toMatchObject({ type: "p", from: "par-a" });
		expect(textOf(blocks(editor)[0])).toBe(WORDS);
		act(() => {
			editor.tf.undo();
		});
		expect(blocks(editor)[0]).toMatchObject({
			type: MEMORY_PARAGRAPH_ELEMENT,
			paragraph: "par-a",
		});
	});

	it("keeps what a paragraph came from through typing and turning into a list or a heading", () => {
		const { editor } = open([line(WORDS, { from: "par-a" })]);
		act(() => {
			editor.tf.select({ path: [0, 0], offset: WORDS.length });
			editor.tf.insertText(" Every night.");
		});
		expect(blocks(editor)[0]?.from).toBe("par-a");
		act(() => setBlockType(editor, KEYS.ul, { at: [0] }));
		expect(blocks(editor)[0]).toMatchObject({
			from: "par-a",
			listStyleType: "disc",
		});
		act(() => setBlockType(editor, "h2", { at: [0] }));
		expect(blocks(editor)[0]).toMatchObject({ type: "h2", from: "par-a" });
		act(() => setBlockType(editor, "blockquote", { at: [0] }));
		expect(JSON.stringify(editor.children)).toContain('"from":"par-a"');
	});

	it("gives a new line after it, or half a word split off it, no origin", () => {
		const { editor } = open([line(WORDS, { from: "par-a" })]);
		act(() => {
			editor.tf.select({ path: [0, 0], offset: WORDS.length });
			editor.tf.insertBreak();
		});
		expect(blocks(editor).map((b) => b.from)).toEqual(["par-a", undefined]);
	});

	it("leaves neod's paragraph alone when its neighbours are turned into something else", () => {
		const { editor } = open([line("Mine."), ref("par-a")]);
		act(() => {
			editor.tf.select({
				anchor: { path: [0, 0], offset: 0 },
				focus: { path: [1, 0], offset: 0 },
			});
			setBlockType(editor, "h3");
		});
		expect(blocks(editor)[1]).toMatchObject({
			type: MEMORY_PARAGRAPH_ELEMENT,
			paragraph: "par-a",
		});
	});

	it("reaches its buttons with Tab from the line it is on", () => {
		const { editor } = open([line("Before."), ref("par-a"), line("After.")]);
		act(() => {
			editor.tf.select({ path: [1, 0], offset: 0 });
		});
		// (jsdom does not carry a key press to the editor: the plugin's handler is called as the editor calls it; the key
		// itself is pressed in the browser by e2e/tests/memory-pages.spec.ts)
		const plugin = editor.getPlugin({ key: MEMORY_PARAGRAPH_ELEMENT });
		const onKeyDown = (
			plugin.handlers as {
				onKeyDown: (c: { editor: PlateEditor; event: object }) => unknown;
			}
		).onKeyDown;
		const prevented = vi.fn();
		let handled: unknown;
		act(() => {
			handled = onKeyDown({
				editor,
				event: { key: "Tab", shiftKey: false, preventDefault: prevented },
			});
		});
		expect(handled).toBe(true);
		expect(prevented).toHaveBeenCalled();
		expect(document.activeElement?.getAttribute("aria-label")).toMatch(
			/^Source 1: /,
		);
		expect(
			screen.getByRole("button", { name: "Edit this paragraph" }),
		).toHaveProperty("tabIndex", 0);
	});

	it("opens a linked page and shows the sources as rows", () => {
		const view = pageView({
			paragraphs: [paragraph({ links: ["other"] })],
			linked: [
				{ id: "other", noteId: "note-other", title: "NAS", incoming: false },
			],
			sources: [fact()],
		});
		const { container, went } = open([ref("par-a")], view);
		fireEvent.click(
			container.querySelector(".mp-foot .mp-link") as HTMLElement,
		);
		expect(went).toEqual(["/notes/note-other"]);
		expect(container.querySelectorAll(".mp-src")).toHaveLength(1);
	});
});

describe("the menus on a page of Memory", () => {
	it("never offer one of neod's paragraphs to write", () => {
		const offered = ENTRIES.flatMap((group) => group.items);
		expect(offered.length).toBeGreaterThan(10);
		expect(offered.map((entry) => entry.value)).not.toContain(
			MEMORY_PARAGRAPH_ELEMENT,
		);
	});
});

describe("Turn into to-do list on a page of Memory", () => {
	const todo = (text: string, more: object = {}) =>
		line(text, { listStyleType: "todo", indent: 1, ...more });
	const all = { first: 0, last: 0, selected: false, noteTitle: "Backups" };

	it("never takes neod's paragraph into an entry, also when it is indented under an item", () => {
		const list = collectCheckList(
			[todo("Buy a disk"), { ...ref("par-a"), indent: 2 }, todo("Label it")],
			all,
		);
		expect(list).toMatchObject({ from: 0, to: 1 });
		expect(JSON.stringify(list)).not.toContain("par-a");
	});

	it("is refused for a list with a paragraph the owner took over", () => {
		for (const blocksOfPage of [
			[todo("Check the share", { from: "par-a" })],
			[todo("Check"), line("The share.", { from: "par-a", indent: 2 })],
		])
			expect(collectCheckList(blocksOfPage, all)).toEqual({
				refused:
					"A list with a paragraph you took over from neod stays on this page. It cannot be turned into a to-do list.",
			});
	});
});
