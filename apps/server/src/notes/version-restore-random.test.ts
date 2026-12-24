// Random pages: a version of a page, edits made since, a second device that types a marker into every block of text without
// having heard of the restore, then the restore, then both are joined. Fixed seeds, so a failure can be repeated. A longer
// run: NEO_RESTORE_ROUNDS=40 (and NEO_RESTORE_PART=0, 1, ... to run several at once).

import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { replaceBlocks } from "./version-restore.js";
import { canonicalContent } from "./versions.js";

type Node = { text?: string; children?: Node[]; [key: string]: unknown };
type Ids = "unique" | "equal" | "some" | "none";

const ROUNDS = Number(process.env.NEO_RESTORE_ROUNDS ?? 1);
const PART = Number(process.env.NEO_RESTORE_PART ?? 0);

// a small seeded generator
const random = (start: number) => {
	let seed = (start * 7919 + 1) % 2_147_483_647;
	const next = () => {
		seed = (seed * 48_271) % 2_147_483_647;
		return seed / 2_147_483_647;
	};
	const below = (n: number) => Math.floor(next() * n);
	const pick = <T>(list: readonly T[]) => list[below(list.length)] as T;
	return { next, below, pick };
};
type Random = ReturnType<typeof random>;

const SYLLABLES = ["ka", "lo", "mi", "nu", "pe", "ra", "so", "tu", "ve", "zi"];
const word = (r: Random) =>
	Array.from({ length: 2 + r.below(3) }, () => r.pick(SYLLABLES)).join("");
const words = (r: Random, least = 3, more = 7) =>
	Array.from({ length: least + r.below(more) }, () => word(r)).join(" ");

/** A block of the page: `key` says which block it is, over the edits. */
interface Block {
	key: number;
	node: Node;
	reworded?: boolean;
}

const isText = (node: Node) =>
	!["table", "code_block", "column_group"].includes(node.type as string);

function makeBlock(r: Random, id: () => Record<string, unknown>): Node {
	const p = (text: string): Node => ({
		type: "p",
		...id(),
		children: [{ text }],
	});
	const kind = r.next();
	if (kind < 0.03)
		return {
			type: "table",
			...id(),
			children: [
				{ type: "tr", children: [{ type: "td", children: [p(words(r))] }] },
			],
		};
	if (kind < 0.06)
		return {
			type: "code_block",
			...id(),
			children: [{ type: "code_line", children: [{ text: words(r) }] }],
		};
	if (kind < 0.08)
		return {
			type: "column_group",
			...id(),
			children: [
				{ type: "column", width: "50%", children: [p(words(r))] },
				{ type: "column", width: "50%", children: [p(words(r))] },
			],
		};
	if (kind < 0.12) return p("");
	if (kind < 0.22)
		return {
			type: "p",
			...id(),
			children: [
				{ text: `${words(r, 2, 3)} ` },
				{
					type: "a",
					url: "https://example.com/a",
					children: [{ text: word(r) }],
				},
				{ text: ` ${words(r, 1, 3)}` },
			],
		};
	if (kind < 0.42)
		return {
			...p(words(r)),
			indent: 1 + r.below(3),
			listStyleType: r.pick(["disc", "decimal", "todo"]),
		};
	return {
		type: r.pick(["p", "p", "p", "p", "h2", "h3", "toggle"]),
		...id(),
		children: [{ text: words(r) }],
	};
}

/** The first plain text of a block that has a word in it. */
const firstText = (node: Node) =>
	node.children?.find(
		(c) => typeof c.text === "string" && c.text.trim() !== "",
	);

function reword(r: Random, block: Block): boolean {
	const leaf = firstText(block.node);
	if (!leaf || block.reworded || !isText(block.node)) return false;
	const parts = (leaf.text as string).split(" ").filter(Boolean);
	if (parts.length < 3) return false;
	if (r.next() < 0.5) parts.splice(r.below(parts.length + 1), 0, word(r));
	else parts[r.below(parts.length)] = word(r);
	const spaced = (leaf.text as string).endsWith(" ") ? " " : "";
	leaf.text = parts.join(" ") + spaced;
	block.reworded = true;
	return true;
}

function format(r: Random, block: Block) {
	const node = block.node;
	if (!isText(node)) return;
	const how = r.below(4);
	const leaf = firstText(node);
	if (how === 0 && node.listStyleType === undefined)
		node.type = node.type === "p" ? "h2" : "p";
	else if (how === 1) node.indent = ((node.indent as number) ?? 0) + 1;
	else if (how === 2 && leaf) leaf.bold = !leaf.bold;
	else if (leaf) {
		const [first, ...rest] = (leaf.text as string).split(" ");
		if (rest.length === 0) return;
		node.children?.splice(
			node.children.indexOf(leaf),
			1,
			{ ...leaf, text: `${first} `, italic: true },
			{ ...leaf, text: rest.join(" ") },
		);
	}
}

interface Case {
	version: Block[];
	current: Block[];
	/** The blocks that moved: they are deleted and put in by a restore. */
	moved: Set<number>;
}

function makeCase(r: Random, size: number, ids: Ids): Case {
	let keys = 0;
	let numbers = 0;
	const id = (): Record<string, unknown> => {
		numbers += 1;
		if (ids === "none") return {};
		if (ids === "equal") return { id: "same" };
		if (ids === "some" && r.next() < 0.4) return { id: `s${r.below(3)}` };
		return { id: `n${numbers}` };
	};
	const block = (): Block => {
		keys += 1;
		return { key: keys, node: makeBlock(r, id) };
	};
	const version = Array.from({ length: size }, block);
	const current = structuredClone(version) as Block[];
	const some = () => r.below(current.length);
	const edits = 1 + r.below(Math.max(3, Math.ceil(size / 5)));
	const added = () => {
		const made = block();
		// As the editor stores it after Enter: the new block has the id of the one before it.
		const at = some();
		const before = current[at]?.node.id;
		if (before !== undefined && ids !== "unique" && r.next() < 0.5)
			made.node.id = before;
		return { made, at: r.next() < 0.1 ? current.length : at };
	};
	for (let i = 0; i < edits; i += 1) {
		const what = r.below(5);
		if (what === 0 || current.length === 0) {
			const { made, at } = added();
			current.splice(at, 0, made);
		} else if (what === 1 && current.length > 1) current.splice(some(), 1);
		else if (what === 2) reword(r, current[some()] as Block);
		else if (what === 3) format(r, current[some()] as Block);
		else reword(r, current[some()] as Block);
	}
	// A run of new lines at one place, now and then.
	if (r.next() < 0.3) {
		const at = some();
		current.splice(
			at,
			0,
			...Array.from({ length: 1 + r.below(size / 8 + 2) }, block),
		);
	}
	// Moves come last, and past at least three blocks of text that stay: else which of two moved is anybody's guess.
	const moved = new Set<number>();
	const inVersion = new Set(version.map((b) => b.key));
	const stays = (b: Block) =>
		inVersion.has(b.key) &&
		isText(b.node) &&
		textOf(b.node) !== "" &&
		!moved.has(b.key);
	const moves = r.next() < 0.4 ? 1 + r.below(1 + size / 200) : 0;
	for (let i = 0; i < moves; i += 1) {
		const from = some();
		const to = r.below(current.length);
		const [low, high] = from < to ? [from + 1, to + 1] : [to, from];
		if (current.slice(low, high).filter(stays).length < 3) continue;
		const [taken] = current.splice(from, 1) as [Block];
		current.splice(to, 0, taken);
		moved.add(taken.key);
	}
	return { version, current, moved };
}

const contentOf = (doc: Y.Doc) => doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
const read = (doc: Y.Doc) =>
	JSON.parse(
		canonicalContent(yTextToSlateElement(contentOf(doc)).children),
	) as Node[];
const fill = (doc: Y.Doc, nodes: Node[]) =>
	contentOf(doc).applyDelta(slateNodesToInsertDelta(nodes as never) as never);

const MARK = /Q\d+q /g;

/** The block without the typed markers, texts of the same marks joined again, as the editor would read it. */
function unmarked(node: Node): Node {
	if (!node.children) return node;
	const children: Node[] = [];
	for (const child of node.children.map(unmarked)) {
		if (typeof child.text !== "string") {
			children.push(child);
			continue;
		}
		const text = child.text.replace(MARK, "");
		if (text === "") continue;
		const last = children.at(-1);
		const marks = (n: Node) => canonicalContent({ ...n, text: "" });
		if (last && typeof last.text === "string" && marks(last) === marks(child))
			last.text += text;
		else children.push({ ...child, text });
	}
	return {
		...node,
		children: children.length > 0 ? children : [{ text: "" }],
	};
}

const textOf = (node: Node): string =>
	node.text ?? (node.children ?? []).map(textOf).join("");

function run(seed: number, size: number, ids: Ids) {
	const r = random(seed);
	const { version, current, moved } = makeCase(r, size, ids);
	const server = new Y.Doc();
	fill(
		server,
		current.map((b) => b.node),
	);
	const device = new Y.Doc();
	Y.applyUpdate(device, Y.encodeStateAsUpdate(server));
	const wanted = (() => {
		const doc = new Y.Doc();
		fill(
			doc,
			version.map((b) => b.node),
		);
		return read(doc);
	})();

	const types = (contentOf(device).toDelta() as { insert: Y.XmlText }[]).map(
		(op) => op.insert,
	);
	const typed: number[] = [];
	device.transact(() => {
		current.forEach((block, i) => {
			const type = types[i] as Y.XmlText;
			// Not into an empty line: with no words, one is as good as another.
			if (!isText(block.node) || textOf(block.node) === "") return;
			type.insert(r.below(type.length + 1), `Q${block.key}q `);
			typed.push(block.key);
		});
	});

	server.transact(() => replaceBlocks(contentOf(server), wanted));
	Y.applyUpdate(device, Y.encodeStateAsUpdate(server));
	Y.applyUpdate(server, Y.encodeStateAsUpdate(device));

	const where = `seed ${seed}, ${size} blocks, ids ${ids}`;
	const result = read(server);
	expect(read(device), where).toEqual(result);
	expect(
		canonicalContent(result.map(unmarked)),
		`${where}: not the version`,
	).toBe(canonicalContent(wanted.map(unmarked)));

	const found = new Map<number, number[]>();
	result.forEach((node, at) => {
		for (const [, key] of textOf(node).matchAll(/Q(\d+)q/g)) {
			const places = found.get(Number(key)) ?? [];
			places.push(at);
			found.set(Number(key), places);
		}
	});
	const place = new Map(version.map((b, i) => [b.key, i]));
	const lost: number[] = [];
	const astray: number[] = [];
	const doubled = [...found].filter(([, places]) => places.length > 1);
	for (const key of typed) {
		const at = place.get(key);
		if (at === undefined || moved.has(key)) continue;
		const got = found.get(key);
		if (!got) lost.push(key);
		else if (got[0] !== at) astray.push(key);
	}
	expect({ where, lost, astray, doubled }).toEqual({
		where,
		lost: [],
		astray: [],
		doubled: [],
	});
}

const KINDS: Ids[] = ["unique", "equal", "some", "none"];

/** [pages of this size for each kind of id, size] */
const SIZES: [number, number][] = [
	[60, 5],
	[30, 12],
	[10, 60],
	[2, 400],
	[1, 3000],
];

describe.each(KINDS)("typed text stays on random pages, ids %s", (ids) => {
	test.each(SIZES)(
		"%i pages of %i blocks",
		(count, size) => {
			for (let round = PART; round < PART + ROUNDS; round += 1)
				for (let i = 0; i < count; i += 1)
					run(size * 100_000 + round * 1000 + i, size, ids);
		},
		600_000,
	);
});
