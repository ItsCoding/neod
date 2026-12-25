// For tests that compare what the editor holds with a stored page.

type Node = { children?: Node[]; [key: string]: unknown };

/**
 * The blocks as shown, without the ids the editor gives in memory to blocks that are stored without one. An id that is
 * stored has to be the same: only what the stored page does not have is left out.
 */
export const withoutOwnIds = (shown: Node[], stored: Node[]): Node[] =>
	shown.map((node, i) => {
		const same = stored[i];
		const { id, ...rest } = node;
		return {
			...(id === undefined || (same && !("id" in same)) ? rest : node),
			...(node.children
				? { children: withoutOwnIds(node.children, same?.children ?? []) }
				: {}),
		};
	});
