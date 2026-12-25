import type { NoteNode } from "@neo/shared";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { TreeSidebar } from "@/features/notes/TreeSidebar";
import type { MemoryTree } from "./tree";

// What the tree of Notes offers for the folders and the rules that neod keeps in place (the server refuses them too).

const node = (
	id: string,
	title: string,
	parentId: string | null,
	kind: "page" | "folder",
	sort: number,
): NoteNode => ({
	id,
	title,
	parentId,
	kind,
	sort,
	tags: [],
	createdAt: 0,
	updatedAt: 0,
	trashedAt: null,
	fullWidth: false,
});

const NODES = [
	node("root", "Memory", null, "folder", 0),
	node("projects", "Projects", "root", "folder", 0),
	node("topics", "Topics", "root", "folder", 1),
	node("rules", "Rules for writing", "root", "page", 2),
	node("page", "invoice-tool", "projects", "page", 0),
	node("own", "My note", null, "page", 1),
];

const memory: MemoryTree = {
	root: "root",
	fixed: new Set(["root", "projects", "topics", "rules"]),
	open: new Set(),
};

function tree() {
	const actions = {
		onOpen: vi.fn(),
		onCreate: vi.fn(),
		onRename: vi.fn(),
		onMoveTo: vi.fn(),
		onTrash: vi.fn(),
		onMove: vi.fn(),
	};
	render(
		<TreeSidebar
			actions={actions}
			expanded={new Set(["root", "projects"])}
			memory={memory}
			nodes={NODES}
			onProblem={() => {}}
			onToggle={() => {}}
			selectedId={null}
		/>,
	);
	return actions;
}

const row = (name: RegExp) => screen.getByRole("treeitem", { name });
const menuOf = (name: RegExp) => {
	fireEvent.contextMenu(row(name));
	return screen.queryByRole("menu");
};
const offered = (menu: HTMLElement | null) =>
	menu
		? within(menu)
				.getAllByRole("menuitem")
				.map((item) => item.textContent?.replace(/F2|Del|Alt [↑↓]/, ""))
		: [];

describe("what Memory keeps in the tree", () => {
	test.each([
		[/^Memory/, ["Open", "New page here", "New folder here"]],
		[/^Projects/, ["Open", "New page here", "New folder here"]],
		[/^Topics/, ["Open", "New page here", "New folder here"]],
		[/^Rules for writing/, ["Open"]],
	])("offers no rename, move or trash for %s", (name, items) => {
		tree();
		expect(offered(menuOf(name))).toEqual(items);
	});

	test("cannot be dragged, renamed or deleted with a key", () => {
		const actions = tree();
		for (const name of [/^Memory/, /^Projects/, /^Topics/, /^Rules/]) {
			const item = row(name);
			expect(item.getAttribute("draggable")).toBe("false");
			fireEvent.keyDown(item, { key: "F2" });
			fireEvent.keyDown(item, { key: "Delete" });
			fireEvent.keyDown(item, { key: "ArrowDown", altKey: true });
			fireEvent.keyDown(item, { key: "ArrowUp", altKey: true });
		}
		expect(actions.onRename).not.toHaveBeenCalled();
		expect(actions.onTrash).not.toHaveBeenCalled();
		expect(actions.onMove).not.toHaveBeenCalled();
	});

	test("leaves a page of Memory like any note", () => {
		const actions = tree();
		const item = row(/^invoice-tool/);
		expect(item.getAttribute("draggable")).toBe("true");
		expect(offered(menuOf(/^invoice-tool/))).toContain("Move to Trash");
		fireEvent.keyDown(item, { key: "F2" });
		expect(actions.onRename).toHaveBeenCalled();
	});
});
