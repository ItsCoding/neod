// A page's blocks as they lie in a Yjs document (as slate-yjs writes them), for tests that write or read the server's page
// without an editor.
import * as Y from "yjs";

type Node = {
	text?: string;
	children?: Node[];
	[key: string]: unknown;
};

export function blockOf(node: unknown): Y.XmlText {
	const { children = [], ...attributes } = node as Node;
	const block = new Y.XmlText();
	for (const [key, value] of Object.entries(attributes))
		block.setAttribute(key, value as never);
	let at = 0;
	for (const child of children) {
		if (child.text === undefined) {
			block.insertEmbed(at, blockOf(child));
			at += 1;
		} else {
			const { text, ...marks } = child;
			block.insert(at, text, marks);
			at += text.length;
		}
	}
	return block;
}

export function writeBlocks(content: Y.XmlText, blocks: readonly unknown[]) {
	for (const [i, block] of blocks.entries())
		content.insertEmbed(i, blockOf(block));
}

function nodeOf(block: Y.XmlText): Node {
	const children = (
		block.toDelta() as {
			insert: string | Y.XmlText;
			attributes?: Record<string, unknown>;
		}[]
	).map(({ insert, attributes }) =>
		typeof insert === "string"
			? { text: insert, ...attributes }
			: nodeOf(insert),
	);
	return {
		...block.getAttributes(),
		children: children.length > 0 ? children : [{ text: "" }],
	};
}

export const readPage = (content: Y.XmlText): Node[] =>
	nodeOf(content).children ?? [];
