// A block that cannot be drawn takes neither the page nor the window with it.
import { render, screen, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as chip from "./date-chip";
import { el, type Node, p, t } from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import * as reveal from "./reveal";
import { installEditorDom } from "./test-dom";

beforeEach(() => {
	installEditorDom();
	vi.restoreAllMocks();
	vi.spyOn(console, "error").mockImplementation(() => {});
});

async function open(blocks: Node[]) {
	let editor: PlateEditor | undefined;
	render(
		<LocalNoteEditor
			onReady={(made) => {
				editor = made;
			}}
			value={[p(t("above")), ...blocks, p(t("below"))] as never}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	return editor as PlateEditor;
}

const around = () => {
	expect(screen.getByText("above")).toBeTruthy();
	expect(screen.getByText("below")).toBeTruthy();
};

describe("an emptied or damaged block", () => {
	it.each([
		["tabs without a tab", el("tabs", [t("")])],
		["tabs with an empty tab", el("tabs", [el("tab", [t("")])])],
		["a tab outside tabs", el("tab", [t("")])],
		["a formula without text", el("equation", [t("")])],
		["a date that is none", el("date", [t("nonsense")])],
		["a box with nothing", el("callout", [t("")], { variant: 7 })],
		["columns without a column", el("column_group", [t("")])],
		[
			"a diagram without a line",
			el("code_block", [t("")], { lang: "mermaid" }),
		],
		["a database without an id", el("database", [t("")], { neoVoid: true })],
		["a card of nothing", el("thing_card", [t("")], { neoVoid: true })],
	])("%s: the page stands", async (_, block) => {
		await open([block]);
		around();
	});

	it("says for tabs without a tab what it is, and can be deleted", async () => {
		const editor = await open([el("tabs", [t("")])]);
		around();
		const before = JSON.stringify(editor.children);
		expect(screen.getByText("This block cannot be shown.")).toBeTruthy();
		expect(JSON.stringify(editor.children)).toBe(before);
		screen.getByRole("button", { name: "Delete the block" }).click();
		await waitFor(() =>
			expect(JSON.stringify(editor.children)).not.toContain('"tabs"'),
		);
		around();
	});
});

it("a block whose drawing fails is replaced by a line, the rest goes on", async () => {
	vi.spyOn(chip, "formatDay").mockImplementation(() => {
		throw new Error("cannot");
	});
	await open([
		p(t("on "), el("date", [t("2027-02-15")], { neoVoid: true }), t(" on")),
	]);
	around();
	expect(screen.getByText("This block cannot be shown.")).toBeTruthy();
});

it("a fault outside every block is said in the page's place", async () => {
	vi.spyOn(reveal, "headingsOf").mockImplementation(() => {
		throw new Error("cannot");
	});
	render(<LocalNoteEditor value={[p(t("above"))] as never} />);
	await waitFor(() =>
		expect(screen.getByRole("alert").textContent).toContain(
			"This page cannot be shown",
		),
	);
});
