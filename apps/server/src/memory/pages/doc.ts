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

/** Takes the references out, wherever they sit. */
function strip(parent: Y.XmlText, ids: ReadonlySet<string>, top: boolean) {
	const cuts: number[] = [];
	let at = 0;
	for (const op of embeds(parent)) {
		if (typeof op.insert === "string") {
			at += op.insert.length;
			continue;
		}
		if (op.insert instanceof Y.XmlText) {
			const id = referenceAt(op.insert);
			if (id !== null && ids.has(id)) cuts.push(at);
			else strip(op.insert, ids, false);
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
	if (plan.remove.length > 0) strip(content, new Set(plan.remove), true);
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
