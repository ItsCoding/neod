import { MEMORY_PARAGRAPH_ELEMENT } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import * as Y from "yjs";

// What neod does to the document of a page: it puts in and takes out its own empty reference elements, and nothing else.
// A paragraph the owner made theirs ("Edit") is a block of theirs that says where it came from (`from`); it is never
// touched, and the paragraph is not put in again. Nothing of this is stored: it is read from the document each time, so
// that undo works.

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The reference that stands for a paragraph in a note. */
export const reference = (id: string) => ({
	type: MEMORY_PARAGRAPH_ELEMENT,
	paragraph: id,
	children: [{ text: "" }],
});

const referenceOf = (node: unknown): string | null =>
	isNode(node) &&
	node.type === MEMORY_PARAGRAPH_ELEMENT &&
	typeof node.paragraph === "string"
		? node.paragraph
		: null;

/** Every node, in the order of the document. A list, not recursion: a page may be nested deeply. */
function* nodesOf(blocks: unknown[]): Generator<Node> {
	const stack = [...blocks].reverse();
	while (stack.length > 0) {
		const node = stack.pop();
		if (!isNode(node)) continue;
		yield node;
		const children = Array.isArray(node.children) ? node.children : [];
		for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
	}
}

export function referencesIn(blocks: unknown[]): string[] {
	const found: string[] = [];
	for (const node of nodesOf(blocks)) {
		const id = referenceOf(node);
		if (id !== null) found.push(id);
	}
	return found;
}

/** The paragraphs the owner made theirs. */
export function takenIn(blocks: unknown[]): Set<string> {
	const found = new Set<string>();
	for (const node of nodesOf(blocks))
		if (typeof node.from === "string") found.add(node.from);
	return found;
}

export interface Wanted {
	id: string;
	project: string;
	insertedAt: number | null;
}

export interface DocPlan {
	/** `after`: a paragraph of the same project the new one follows; null: at the end. */
	insert: { id: string; after: string | null }[];
	/** References nothing keeps. */
	remove: string[];
	/** Wanted and there: remember it. */
	inserted: string[];
	/** Made the owner's, or taken out by the owner: never put in again. */
	taken: string[];
	removedByOwner: string[];
}

/**
 * `wanted`: what the page should hold, in order. `kept`: the paragraphs whose reference stays where it is, wanted or not
 * (a hidden one may be true again).
 */
export function planDoc(
	blocks: unknown[],
	wanted: Wanted[],
	kept: ReadonlySet<string>,
): DocPlan {
	const references = referencesIn(blocks);
	const there = new Set(references);
	const taken = takenIn(blocks);
	const ids = new Set(wanted.map((w) => w.id));
	const plan: DocPlan = {
		insert: [],
		remove: [
			...new Set(references.filter((id) => !ids.has(id) && !kept.has(id))),
		],
		inserted: [],
		taken: [],
		removedByOwner: [],
	};
	const projectOf = new Map(wanted.map((w) => [w.id, w.project]));
	/** The last reference of each project, as the page will have it. */
	const last = new Map<string, string>();
	for (const id of references) {
		const project = projectOf.get(id);
		if (project !== undefined) last.set(project, id);
	}
	for (const { id, project, insertedAt } of wanted) {
		if (there.has(id)) plan.inserted.push(id);
		else if (taken.has(id)) plan.taken.push(id);
		else if (insertedAt !== null) plan.removedByOwner.push(id);
		else {
			plan.insert.push({ id, after: last.get(project) ?? null });
			last.set(project, id);
		}
	}
	return plan;
}

interface Op {
	insert: unknown;
}

const embeds = (parent: Y.XmlText): Op[] => parent.toDelta() as Op[];

const referenceAt = (child: Y.XmlText): string | null => {
	const attributes = child.getAttributes() as Node;
	return attributes.type === MEMORY_PARAGRAPH_ELEMENT &&
		typeof attributes.paragraph === "string"
		? attributes.paragraph
		: null;
};

const holds = (element: Y.XmlText, id: string): boolean =>
	referenceAt(element) === id ||
	embeds(element).some(
		(op) => op.insert instanceof Y.XmlText && holds(op.insert, id),
	);

const insertOf = (blocks: unknown[]) =>
	slateNodesToInsertDelta(blocks as never) as unknown[];

/** Whether anything is written in an element, or in one inside it. */
const holdsWords = (element: Y.XmlText): boolean =>
	embeds(element).some((op) =>
		typeof op.insert === "string"
			? op.insert !== ""
			: op.insert instanceof Y.XmlText && holdsWords(op.insert),
	);

/**
 * Takes out the elements `drop` names, wherever they sit. `keepWords`: one with words in it stays, as a paragraph of the
 * owner's. neod's references are empty; only a client that does not treat them as void can have typed into one.
 */
function strip(
	parent: Y.XmlText,
	drop: (element: Y.XmlText) => boolean,
	top: boolean,
	keepWords = false,
) {
	const cuts: number[] = [];
	let at = 0;
	for (const op of embeds(parent)) {
		if (typeof op.insert === "string") {
			at += op.insert.length;
			continue;
		}
		if (op.insert instanceof Y.XmlText) {
			if (!drop(op.insert)) strip(op.insert, drop, false, keepWords);
			else if (keepWords && holdsWords(op.insert)) {
				op.insert.setAttribute("type", "p");
				op.insert.removeAttribute("paragraph");
			} else cuts.push(at);
		}
		at += 1;
	}
	if (cuts.length === 0) return;
	for (const cut of cuts.reverse()) parent.delete(cut, 1);
	// an editor needs a line in every block it holds
	if (!top && parent.length === 0)
		parent.applyDelta(
			insertOf([{ type: "p", children: [{ text: "" }] }]) as never,
		);
}

export function applyPlan(
	content: Y.XmlText,
	plan: Pick<DocPlan, "insert" | "remove">,
): void {
	if (plan.remove.length > 0) {
		const ids = new Set(plan.remove);
		strip(content, (e) => ids.has(referenceAt(e) ?? ""), true, true);
	}
	for (const { id, after } of plan.insert) {
		let at = content.length;
		if (after !== null) {
			let place = 0;
			for (const op of embeds(content)) {
				const length = typeof op.insert === "string" ? op.insert.length : 1;
				place += length;
				if (op.insert instanceof Y.XmlText && holds(op.insert, after))
					at = place;
			}
		}
		content.applyDelta([
			...(at > 0 ? [{ retain: at }] : []),
			...insertOf([reference(id)]),
		] as never);
	}
}

/**
 * Takes out what the owner made theirs of these paragraphs. Only for a deletion the owner asked for with "Delete them too":
 * nothing else of neod takes a word of theirs.
 */
export function removeTaken(content: Y.XmlText, ids: ReadonlySet<string>) {
	strip(
		content,
		(element) => {
			const { from } = element.getAttributes() as Node;
			return typeof from === "string" && ids.has(from);
		},
		true,
	);
}

/** `removeTaken` for the blocks of a kept version; the same blocks where there is nothing to take. */
export function withoutTaken(
	blocks: unknown[],
	ids: ReadonlySet<string>,
): unknown[] {
	if (![...takenIn(blocks)].some((id) => ids.has(id))) return blocks;
	const clean = (list: unknown[], top: boolean): unknown[] => {
		const kept = list.flatMap((node) => {
			if (!isNode(node)) return [node];
			if (typeof node.from === "string" && ids.has(node.from)) return [];
			return Array.isArray(node.children)
				? [{ ...node, children: clean(node.children, false) }]
				: [node];
		});
		return kept.length > 0 || top
			? kept
			: [{ type: "p", children: [{ text: "" }] }];
	};
	return clean(blocks, true);
}

/** Whether a page holds anything of the owner's: more than references and empty lines. */
export function hasOwnContent(blocks: unknown[]): boolean {
	return blocks.some((block) => {
		if (referenceOf(block) !== null)
			return [...nodesOf([block])].some(
				(node) => typeof node.text === "string" && node.text !== "",
			);
		if (!isNode(block) || block.type !== "p") return true;
		const children = Array.isArray(block.children) ? block.children : [];
		return children.some(
			(child) => !isNode(child) || child.text !== "" || "type" in child,
		);
	});
}

/**
 * The blocks a restore writes: those of the version, with the paragraphs the page shows now that the version does not.
 * Without this a restore would look like the owner taking out everything neod wrote since.
 */
export function keepReferences(
	current: unknown[],
	version: unknown[],
): unknown[] {
	const shown = new Set([...referencesIn(version), ...takenIn(version)]);
	const result = [...version];
	let previous: string | null = null;
	for (const id of referencesIn(current)) {
		if (!shown.has(id)) {
			const after = previous;
			const at =
				after === null
					? -1
					: result.findIndex((block) => referencesIn([block]).includes(after));
			result.splice(at < 0 ? result.length : at + 1, 0, reference(id));
			shown.add(id);
		}
		previous = id;
	}
	return result;
}
