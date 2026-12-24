import { slateNodesToInsertDelta } from "@slate-yjs/core";
import * as Y from "yjs";
import type { NotesLive } from "./events.js";
import { blocksOf } from "./version-keeper.js";
import { canonicalContent, type NoteVersions } from "./versions.js";

// A restore is one ordinary edit of the page: only the top-level blocks that differ are replaced, so a device that types in
// another block keeps its text and its cursor. The page as it was is kept first; without that copy nothing happens.

/** Finding what two pages share is a table of one times the other; beyond this the differing middle is replaced whole. */
const MAX_PAIRS = 4_000_000;

/** The pairs [in a, in b] of the longest common sequence. */
function common(a: string[], b: string[]): [number, number][] {
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
	let tail = 0;
	while (
		tail < a.length - head &&
		tail < b.length - head &&
		a[a.length - 1 - tail] === b[b.length - 1 - tail]
	)
		tail += 1;
	const pairs: [number, number][] = [];
	for (let i = 0; i < head; i += 1) pairs.push([i, i]);
	const n = a.length - head - tail;
	const m = b.length - head - tail;
	if (n > 0 && m > 0 && n * m <= MAX_PAIRS) {
		const width = m + 1;
		const best = new Uint32Array((n + 1) * width);
		const at = (i: number, j: number) => best[i * width + j] as number;
		for (let i = n - 1; i >= 0; i -= 1)
			for (let j = m - 1; j >= 0; j -= 1)
				best[i * width + j] =
					a[head + i] === b[head + j]
						? at(i + 1, j + 1) + 1
						: Math.max(at(i + 1, j), at(i, j + 1));
		for (let i = 0, j = 0; i < n && j < m; ) {
			if (a[head + i] === b[head + j]) pairs.push([head + i++, head + j++]);
			else if (at(i + 1, j) >= at(i, j + 1)) i += 1;
			else j += 1;
		}
	}
	for (let i = tail; i > 0; i -= 1) pairs.push([a.length - i, b.length - i]);
	return pairs;
}

/** Makes `content` read as `blocks`, replacing only the blocks that differ. */
export function replaceBlocks(content: Y.XmlText, blocks: unknown[]): void {
	const delta = content.toDelta() as { insert: unknown }[];
	const insert = (part: unknown[]) =>
		slateNodesToInsertDelta(part as never) as unknown[];
	// A page holds one embedded type per block. Anything else is replaced as a whole.
	if (!delta.every((op) => op.insert instanceof Y.XmlText)) {
		content.delete(0, content.length);
		if (blocks.length > 0) content.applyDelta(insert(blocks) as never);
		return;
	}
	const current = blocksOf(content);
	const pairs = common(
		current.map(canonicalContent),
		blocks.map(canonicalContent),
	);
	pairs.push([current.length, blocks.length]);
	const ops: unknown[] = [];
	let i = 0;
	let j = 0;
	for (const [keptHere, keptThere] of pairs) {
		if (keptHere > i) ops.push({ delete: keptHere - i });
		if (keptThere > j) ops.push(...insert(blocks.slice(j, keptThere)));
		if (keptHere < current.length) ops.push({ retain: 1 });
		i = keptHere + 1;
		j = keptThere + 1;
	}
	content.applyDelta(ops as never);
}

/**
 * Puts the version back into its page. Returns the id of the version that holds the page as it was (restoring that one
 * undoes this). Throws, and leaves the page alone, when the page cannot be edited or that copy cannot be saved.
 */
export function restoreVersion(
	versions: NoteVersions,
	live: NotesLive,
	id: string,
	noteId: string,
	device: string,
): { keptId: string } {
	const blocks = versions.content(id);
	let keptId = "";
	live.edit(
		noteId,
		{ name: "Restore", color: "#64748b" },
		(content) => replaceBlocks(content, blocks),
		{
			device,
			before(content, last) {
				keptId = versions.save({
					noteId,
					...last,
					reason: "restore",
					json: canonicalContent(blocksOf(content)),
				});
			},
		},
	);
	return { keptId };
}
