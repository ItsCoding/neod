// Mentions ("@") and live cards as a page stores them, and what a page names. The name is the element's text: everything
// that reads a page (search, copy, versions, the Assistant) reads the name without knowing about mentions. `neoInline` and
// `neoVoid` are what an editor that does not know the element goes by, so it is left as it is (editor/plugins/later-kit).
import { z } from "zod";
import { NoteId } from "./notes.js";
import { DbThingValue, ThingKind } from "./notes-db-types.js";

export const MENTION = "mention";
export const THING_CARD = "thing_card";
export const PAGE_TARGET = "page";
export type MentionKind = ThingKind | typeof PAGE_TARGET;

/** The things a live card is for. */
export const CARD_KINDS = ["machine", "stack", "backup"] as const;

const SNIPPET_MAX = 140;
/** The most things and pages one page is listed under. */
export const NAMED_MAX = 1000;
/** Looking through a page stops after this many nodes. */
const MAX_NODES = 200_000;

export const mentionElement = (
	kind: MentionKind,
	ref: string,
	name: string,
) => ({
	type: MENTION,
	neoInline: true,
	neoVoid: true,
	kind,
	ref,
	children: [{ text: name }],
});

export const thingCardElement = (
	kind: ThingKind,
	ref: string,
	name: string,
) => ({
	type: THING_CARD,
	neoVoid: true,
	kind,
	ref,
	children: [{ text: name }],
});

export interface MentionRef {
	kind: MentionKind;
	ref: string;
}

/** What a stored element names; null for anything that is not a mention or a card with an id neod could have made. */
export function mentionRefOf(node: unknown): MentionRef | null {
	if (typeof node !== "object" || node === null) return null;
	const { type, kind, ref } = node as Record<string, unknown>;
	if (type !== MENTION && type !== THING_CARD) return null;
	if (kind === PAGE_TARGET)
		return type === MENTION && NoteId.safeParse(ref).success
			? { kind, ref: ref as string }
			: null;
	const thing = ThingKind.safeParse(kind);
	if (!thing.success) return null;
	const id = DbThingValue.shape.id.safeParse(ref);
	return id.success ? { kind: thing.data, ref: id.data } : null;
}

export interface NamedRef extends MentionRef {
	/** The line it stands in; empty for a card. */
	snippet: string;
}

type Node = { text?: unknown; type?: unknown; children?: unknown };

const childrenOf = (node: unknown): Node[] => {
	const children = (node as Node | null)?.children;
	return Array.isArray(children) ? (children as Node[]) : [];
};

/** The text of one line, read only as far as a snippet needs. */
function lineText(nodes: readonly Node[]): string {
	let out = "";
	const stack = [...nodes].reverse();
	while (stack.length > 0 && out.length <= SNIPPET_MAX) {
		const node = stack.pop() as Node;
		if (typeof node?.text === "string") out += node.text;
		else stack.push(...childrenOf(node).reverse());
	}
	const line = out.replace(/\s+/g, " ").trim();
	return line.length > SNIPPET_MAX ? `${line.slice(0, SNIPPET_MAX)}…` : line;
}

/** What a page names, each thing or page once, in the order of the page. Never recurses: a page may be hostile. */
export function namedIn(content: readonly unknown[]): NamedRef[] {
	const found = new Map<string, NamedRef>();
	/** Each line is read once, however much it names. */
	const lines = new Map<readonly Node[], string>();
	const snippetOf = (line: readonly Node[]) => {
		let text = lines.get(line);
		if (text === undefined) {
			text = lineText(line);
			lines.set(line, text);
		}
		return text;
	};
	if (!Array.isArray(content)) return [];
	const stack: { node: Node; around: readonly Node[] }[] = [];
	const push = (nodes: readonly Node[]) => {
		for (let i = nodes.length - 1; i >= 0; i--)
			stack.push({ node: nodes[i] as Node, around: nodes });
	};
	push(content as Node[]);
	for (
		let seen = 0;
		stack.length > 0 && seen < MAX_NODES && found.size < NAMED_MAX;
		seen++
	) {
		const { node, around } = stack.pop() as (typeof stack)[number];
		const named = mentionRefOf(node);
		if (named) {
			const key = `${named.kind}:${named.ref}`;
			if (!found.has(key))
				found.set(key, {
					...named,
					snippet: node.type === THING_CARD ? "" : snippetOf(around),
				});
			continue;
		}
		push(childrenOf(node));
	}
	return [...found.values()];
}

export const NotesNamingInput = z.strictObject({
	kind: z.enum([...ThingKind.options, PAGE_TARGET]),
	ref: DbThingValue.shape.id,
});
export type NotesNamingInput = z.infer<typeof NotesNamingInput>;

/** `reading`: neod has not yet read every page since its start, so there may be more. */
export interface NotesNaming {
	pages: NotesNamer[];
	reading: boolean;
}

/** A page (or a database, by one of its rows) that names a thing or another page. */
export interface NotesNamer {
	id: string;
	title: string;
	/** The title of the folder it is in; empty at the top. */
	folder: string;
	/** The line that names it, or the row. */
	snippet: string;
	updatedAt: number;
}
