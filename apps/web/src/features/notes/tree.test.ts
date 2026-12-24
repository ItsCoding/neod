import type { NoteNode } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	allTags,
	ancestorsOf,
	buildTree,
	dropIndex,
	flatten,
	isWithin,
	moveTargets,
	pathLabel,
	trashedBelow,
	trashRoots,
} from "./tree";

let counter = 0;
const note = (
	id: string,
	over: Partial<NoteNode> & { title?: string } = {},
): NoteNode => ({
	id,
	parentId: null,
	kind: "page",
	title: over.title ?? id,
	sort: 0,
	tags: [],
	createdAt: ++counter,
	updatedAt: counter,
	trashedAt: null,
	fullWidth: false,
	...over,
});

const nodes: NoteNode[] = [
	note("work", { kind: "folder", sort: 0 }),
	note("plans", { kind: "folder", parentId: "work", sort: 0 }),
	note("q1", { parentId: "plans", sort: 0, tags: ["plan", "2026"] }),
	note("minutes", { parentId: "work", sort: 1, tags: ["plan"] }),
	note("home", { sort: 1 }),
	note("old", { kind: "folder", sort: 2, trashedAt: 100 }),
	note("old1", { parentId: "old", trashedAt: 100 }),
	note("lone", { sort: 3, trashedAt: 50 }),
];

describe("the notes tree", () => {
	it("nests the live notes in order and leaves the trash out", () => {
		const forest = buildTree(nodes);
		expect(forest.map((t) => t.node.id)).toEqual(["work", "home"]);
		expect(forest[0]?.children.map((t) => t.node.id)).toEqual([
			"plans",
			"minutes",
		]);
	});

	it("shows the children of expanded folders only", () => {
		const forest = buildTree(nodes);
		const closed = flatten(forest, new Set());
		expect(closed.map((r) => r.node.id)).toEqual(["work", "home"]);
		const open = flatten(forest, new Set(["work", "plans"]));
		expect(open.map((r) => [r.node.id, r.depth])).toEqual([
			["work", 0],
			["plans", 1],
			["q1", 2],
			["minutes", 1],
			["home", 0],
		]);
		expect(open[0]).toMatchObject({
			hasChildren: true,
			expanded: true,
			position: 0,
			siblings: 2,
		});
	});

	it("names the path and finds what lies below", () => {
		expect(ancestorsOf(nodes, "q1").map((n) => n.id)).toEqual([
			"work",
			"plans",
		]);
		expect(pathLabel(nodes, "q1")).toBe("work / plans / q1");
		expect(isWithin(nodes, "q1", "work")).toBe(true);
		expect(isWithin(nodes, "work", "work")).toBe(true);
		expect(isWithin(nodes, "home", "work")).toBe(false);
	});

	it("offers only folders a note can legally move into", () => {
		const targets = moveTargets(nodes, "work").map((n) => n.id);
		// Not itself, not what is below it, not the trash.
		expect(targets).toEqual([]);
		expect(moveTargets(nodes, "q1").map((n) => n.id)).toEqual(["work"]);
		expect(moveTargets(nodes, "home").map((n) => n.id)).toEqual([
			"work",
			"plans",
		]);
	});

	it("counts the drop position without the moved note", () => {
		// Moving "minutes" in front of "plans": plans is first among the others.
		expect(dropIndex(nodes, "minutes", "work", "plans")).toBe(0);
		// Moving "plans" in front of "minutes": minutes is first once plans is gone.
		expect(dropIndex(nodes, "plans", "work", "minutes")).toBe(0);
		// Last, and a before-id that is not there also means last.
		expect(dropIndex(nodes, "home", "work", null)).toBe(2);
		expect(dropIndex(nodes, "home", "work", "ghost")).toBe(2);
		// Top level without the moved note.
		expect(dropIndex(nodes, "home", null, "work")).toBe(0);
	});

	it("lists trash roots, newest first, and counts what lies below", () => {
		const roots = trashRoots(nodes);
		expect(roots.map((n) => n.id)).toEqual(["old", "lone"]);
		expect(trashedBelow(nodes, roots[0] as NoteNode)).toBe(1);
		expect(trashedBelow(nodes, roots[1] as NoteNode)).toBe(0);
	});

	it("keeps a page trashed earlier on its own in the list when its folder is trashed later", () => {
		const mixed: NoteNode[] = [
			note("f", { kind: "folder", trashedAt: 200 }),
			note("early", { parentId: "f", trashedAt: 100 }),
			note("with", { parentId: "f", trashedAt: 200 }),
		];
		expect(trashRoots(mixed).map((n) => n.id)).toEqual(["f", "early"]);
	});

	it("counts tags of live notes only", () => {
		expect(allTags(nodes)).toEqual([
			{ tag: "plan", count: 2 },
			{ tag: "2026", count: 1 },
		]);
	});
});
