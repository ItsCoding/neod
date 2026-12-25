// Boxes, formulas, diagrams and tabs in the editor itself.
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	asStored,
	box,
	DRAWN_PAGE,
	diagram,
	el,
	formula,
	line,
	type Node,
	p,
	t,
	tab,
	tabs,
} from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { withoutOwnIds } from "./test-ids";
import { insertBlock, setBlockType } from "./transforms";

const drawn: string[] = [];
vi.mock("./diagram-draw", () => ({
	drawDiagram: async (text: string) => {
		drawn.push(text);
		return text.includes("broken")
			? { ok: false, reason: "Unclosed edge label.", line: 2 }
			: { ok: true, svg: "<svg/>", width: 10 };
	},
}));

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function open(
	value: Node[],
	options: { readOnly?: boolean } = {},
): Promise<{
	editor: PlateEditor;
	container: HTMLElement;
	changes: () => number;
	content: () => Node[];
}> {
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

beforeEach(() => {
	installEditorDom();
	// Nothing is laid out here: everything counts as seen.
	vi.stubGlobal("IntersectionObserver", undefined);
	URL.createObjectURL = () => "blob:neo-host/1";
	URL.revokeObjectURL = () => {};
});
afterEach(() => {
	drawn.length = 0;
});

it("opens a page with every drawn thing without changing it", async () => {
	const seen = await open(DRAWN_PAGE);
	await act(() => new Promise((done) => setTimeout(done, 100)));
	expect(withoutOwnIds(seen.content(), asStored(DRAWN_PAGE))).toEqual(
		asStored(DRAWN_PAGE),
	);
});

describe("boxes", () => {
	const five = ["note", "tip", "warning", "danger", "success"].map((kind) =>
		box(kind, `a ${kind}`),
	);

	it("names each kind", async () => {
		await open([...five, p(t(""))]);
		for (const name of ["Note", "Tip", "Warning", "Danger", "Success"])
			expect(screen.getByRole("button", { name })).toBeTruthy();
	});

	it("reads a callout of today as a note with its own symbol, and writes nothing", async () => {
		const page = [el("callout", [t("old")], { icon: "🔥" }), p(t(""))];
		const seen = await open(page);
		expect(screen.getByRole("button", { name: "Note" })).toBeTruthy();
		expect(
			screen.getByRole("button", { name: /Change the kind of box/ })
				.textContent,
		).toBe("🔥");
		expect(withoutOwnIds(seen.content(), page)).toEqual(page);
	});

	it("gets a kind when one is chosen, and loses its symbol then", async () => {
		const seen = await open([
			el("callout", [t("old")], { icon: "🔥" }),
			p(t("")),
		]);
		fireEvent.click(
			screen.getByRole("button", { name: /Change the kind of box/ }),
		);
		fireEvent.click(await screen.findByRole("button", { name: "Danger" }));
		expect(seen.content()[0]).toMatchObject({ variant: "danger" });
		expect(seen.content()[0]).not.toHaveProperty("icon");
	});

	it("folds by its title, and the page keeps that", async () => {
		const seen = await open([box("tip", "hidden words"), p(t(""))]);
		const title = screen.getByRole("button", { name: "Tip" });
		fireEvent.click(title);
		await waitFor(() =>
			expect(title.getAttribute("aria-expanded")).toBe("false"),
		);
		expect(seen.content()[0]).toMatchObject({ folded: true });
		expect(seen.container.querySelector(".nt-folded")?.textContent).toBe(
			"hidden words",
		);
		fireEvent.click(title);
		await waitFor(() =>
			expect(title.getAttribute("aria-expanded")).toBe("true"),
		);
	});

	it("opens for someone who may only look, without a change", async () => {
		const page = [box("tip", "hidden words", { folded: true }), p(t(""))];
		const seen = await open(page, { readOnly: true });
		const title = screen.getByRole("button", { name: "Tip" });
		fireEvent.click(title);
		await waitFor(() =>
			expect(title.getAttribute("aria-expanded")).toBe("true"),
		);
		expect(withoutOwnIds(seen.content(), page)).toEqual(page);
		expect(
			screen.queryByRole("button", { name: /Change the kind/ }),
		).toBeNull();
	});

	it("shows its text while the cursor is in it", async () => {
		const seen = await open([box("tip", "words", { folded: true }), p(t(""))]);
		await act(async () => seen.editor.tf.select({ path: [0, 0], offset: 1 }));
		expect(seen.container.querySelector(".nt-folded")).toBeNull();
	});
});

describe("formulas", () => {
	it("draws them, on their own and in a line", async () => {
		const { container } = await open([formula("a^2"), line("one"), p(t(""))]);
		await waitFor(() =>
			expect(container.querySelectorAll(".katex")).toHaveLength(2),
		);
	});

	it("is edited in a field, live", async () => {
		const seen = await open([formula("a^2"), p(t(""))]);
		fireEvent.click(
			screen.getByRole("button", { name: "Edit the formula a^2" }),
		);
		const field = await screen.findByRole("textbox", {
			name: "Formula (KaTeX)",
		});
		fireEvent.change(field, { target: { value: "a^3+b" } });
		expect(seen.content()[0]).toEqual(
			expect.objectContaining({ children: [{ text: "a^3+b" }] }),
		);
	});

	it("has no field for someone who may only look", async () => {
		await open([formula("a^2"), p(t(""))], { readOnly: true });
		expect(
			screen.queryByRole("button", { name: /Edit the formula/ }),
		).toBeNull();
	});

	it("says what is wrong with one that cannot be drawn", async () => {
		const { container } = await open([formula("\\frac{"), p(t(""))]);
		await waitFor(() =>
			expect(container.querySelector(".nt-math-fault")).not.toBeNull(),
		);
		expect(container.querySelector(".nt-math-fault code")?.textContent).toBe(
			"\\frac{",
		);
	});

	it("is made from the menu and by typing", async () => {
		const seen = await open([p(t(""))]);
		await act(async () => {
			seen.editor.tf.select({ path: [0, 0], offset: 0 });
			for (const sign of "so $$x^2$$") seen.editor.tf.insertText(sign);
		});
		expect(seen.content()[0]?.children?.[1]).toMatchObject({
			type: "inline_equation",
			neoInline: true,
			neoVoid: true,
			children: [{ text: "x^2" }],
		});
		await act(async () => {
			seen.editor.tf.insertBreak();
			insertBlock(seen.editor, "equation");
		});
		expect(seen.content().map((n) => n.type)).toContain("equation");
		await screen.findByRole("textbox", { name: "Formula (KaTeX)" });
	});

	it("keeps its type under the shortcuts and the menu", async () => {
		const seen = await open([formula("a"), p(t(""))]);
		await act(async () => {
			setBlockType(seen.editor, "h1", { at: [0] });
			seen.editor.tf.select({ path: [0, 0], offset: 0 });
			seen.editor.tf.toggleBlock("h2");
		});
		expect(seen.content()[0]?.type).toBe("equation");
	});
});

describe("typing shortcuts for boxes and formulas", () => {
	const typed = async (words: string) => {
		const seen = await open([p(t(""))]);
		await act(async () => {
			seen.editor.tf.select({ path: [0, 0], offset: 0 });
			for (const sign of words) seen.editor.tf.insertText(sign);
		});
		return seen.content()[0];
	};

	it("makes a box from :::warning and a space", async () => {
		expect(await typed(":::warning ")).toMatchObject({
			type: "callout",
			variant: "warning",
			children: [{ text: "" }],
		});
	});

	it("makes a formula block from $$ and a space", async () => {
		expect(await typed("$$ ")).toMatchObject({
			type: "equation",
			neoVoid: true,
		});
	});

	it("leaves amounts of money alone", async () => {
		expect(await typed("5$ and 6$ ")).toMatchObject({
			type: "p",
			children: [{ text: "5$ and 6$ " }],
		});
	});
});

describe("diagrams", () => {
	it("draws the text beside it as a picture from a blob address", async () => {
		await open([diagram("flowchart TD", "  A --> B"), p(t(""))]);
		const picture = await screen.findByRole("img", {
			name: /Diagram \(flowchart\)/,
		});
		expect(picture.getAttribute("src")).toMatch(/^blob:/);
		expect(drawn).toEqual(["flowchart TD\n  A --> B"]);
	});

	it("says the line of a fault, and keeps the text", async () => {
		const page = [diagram("flowchart TD", "  broken"), p(t(""))];
		const seen = await open(page);
		expect((await screen.findByRole("status")).textContent).toContain(
			"Line 2: Unclosed edge label. The text is kept.",
		);
		expect(withoutOwnIds(seen.content(), page)).toEqual(page);
	});

	it("can show the drawing alone, which changes nothing", async () => {
		const page = [diagram("pie"), p(t(""))];
		const seen = await open(page);
		fireEvent.click(
			screen.getByRole("button", { name: "Show only the drawing" }),
		);
		expect(seen.container.querySelector("pre.nt-folded")).not.toBeNull();
		expect(withoutOwnIds(seen.content(), page)).toEqual(page);
	});
});

describe("tabs", () => {
	const page = [
		tabs(tab("one", p(t("first words"))), tab("two", p(t("second words")))),
		p(t("end")),
	];
	const names = () => screen.getAllByRole("tab").map((tab) => tab.textContent);
	const panels = (container: HTMLElement) =>
		[...container.querySelectorAll(".nt-tab-panel")].map((e) =>
			e.textContent?.replaceAll("\uFEFF", ""),
		);
	const titles = (content: Node[]) =>
		content[0]?.children?.map((tab) => tab.children?.[0]?.children?.[0]?.text);

	it("shows one tab at a time, without a change", async () => {
		const seen = await open(page);
		expect(names()).toEqual(["one", "two"]);
		expect(panels(seen.container)).toEqual(["onefirst words"]);
		fireEvent.click(screen.getByRole("tab", { name: "two" }));
		expect(panels(seen.container)).toEqual(["twosecond words"]);
		expect(withoutOwnIds(seen.content(), page)).toEqual(page);
	});

	it("can be looked through by someone who may only look", async () => {
		const seen = await open(page, { readOnly: true });
		fireEvent.click(screen.getByRole("tab", { name: "two" }));
		expect(panels(seen.container)).toEqual(["twosecond words"]);
		expect(screen.queryByRole("button", { name: "Add a tab" })).toBeNull();
	});

	it("is moved through with the arrow keys and reordered with Alt", async () => {
		const seen = await open(page);
		fireEvent.keyDown(screen.getByRole("tab", { name: "one" }), {
			key: "ArrowRight",
		});
		expect(
			screen.getByRole("tab", { name: "two" }).getAttribute("aria-selected"),
		).toBe("true");
		fireEvent.keyDown(screen.getByRole("tab", { name: "two" }), {
			key: "ArrowLeft",
			altKey: true,
		});
		await waitFor(() => expect(names()).toEqual(["two", "one"]));
		expect(titles(seen.content())).toEqual(["two", "one"]);
	});

	it("is renamed by pressing the shown one again", async () => {
		const seen = await open(page);
		fireEvent.click(screen.getByRole("tab", { name: "one" }));
		const field = screen.getByRole("textbox", {
			name: "Name of the tab",
		}) as HTMLInputElement;
		// all of the old name is selected, so that typing replaces it
		expect([field.selectionStart, field.selectionEnd]).toEqual([0, 3]);
		fireEvent.change(field, { target: { value: "build-vm" } });
		fireEvent.keyDown(field, { key: "Enter" });
		expect(titles(seen.content())).toEqual(["build-vm", "two"]);
	});

	it("takes a new tab, and asks before one goes with what is in it", async () => {
		const seen = await open(page);
		fireEvent.click(screen.getByRole("button", { name: "Add a tab" }));
		await waitFor(() => expect(names()).toEqual(["one", "two", "Tab 3"]));
		fireEvent.keyDown(screen.getByRole("tab", { name: "one" }), {
			key: "Delete",
		});
		expect((await screen.findByRole("dialog")).textContent).toContain(
			"Everything in this tab is deleted with it.",
		);
		fireEvent.click(screen.getByRole("button", { name: "Delete tab" }));
		await waitFor(() =>
			expect(titles(seen.content())).toEqual(["two", "Tab 3"]),
		);
		// the keyboard is on the tab that is shown now
		await waitFor(() =>
			expect(document.activeElement?.getAttribute("role")).toBe("tab"),
		);
		expect(JSON.stringify(seen.content())).not.toContain("first words");
	});

	it("shows the tab the cursor is in", async () => {
		const seen = await open(page);
		await act(async () =>
			seen.editor.tf.select({ path: [0, 1, 1, 0], offset: 1 }),
		);
		await waitFor(() =>
			expect(panels(seen.container)).toEqual(["twosecond words"]),
		);
	});

	it("keeps text inside its tab under Backspace and Delete", async () => {
		const seen = await open(page);
		await act(async () => {
			seen.editor.tf.select({ path: [0, 0, 1, 0], offset: 0 });
			seen.editor.tf.deleteBackward("character");
			seen.editor.tf.select({ path: [0, 0, 1, 0], offset: 11 });
			seen.editor.tf.deleteForward("character");
		});
		expect(withoutOwnIds(seen.content(), page)).toEqual(page);
	});

	it("does not leave the cursor in a name", async () => {
		const seen = await open(page);
		await act(async () =>
			seen.editor.tf.select({ path: [0, 0, 0, 0], offset: 0 }),
		);
		expect(seen.editor.selection?.anchor.path).toEqual([0, 0, 1, 0]);
	});

	it("is made from the menu with two tabs, and two columns too", async () => {
		const seen = await open([p(t(""))]);
		await act(async () => {
			seen.editor.tf.select({ path: [0, 0], offset: 0 });
			insertBlock(seen.editor, "action_tabs");
		});
		expect(seen.content()[0]).toMatchObject({ type: "tabs" });
		expect(names()).toEqual(["Tab 1", "Tab 2"]);
		await act(async () => {
			seen.editor.tf.select(
				seen.editor.api.end([seen.editor.children.length - 1]) as never,
			);
			insertBlock(seen.editor, "action_two_columns");
		});
		const group = seen.content().find((n) => n.type === "column_group");
		expect(group?.children).toHaveLength(2);
	});
});
