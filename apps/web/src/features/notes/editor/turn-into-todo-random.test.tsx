// One device turns a check list into a to-do list while another types into the same page, in every order the seeds find:
// before the question, while the database is made, after its answer, around undo and redo. What the first device hears
// from the server arrives late, also when it undoes or redoes. The other device also removes or moves the block of the
// database and types under it. Fixed seeds: a failure names its seed and repeats. More of them: `NEO_TURN_SEEDS=2000`.
//
// The one order left out is the one nothing can cover: the other device types into the list after the server has
// answered the last question and before the first device's change reaches it (milliseconds in use). Such text is
// deleted with its line, as when a line is deleted while somebody types in it.
import { YjsPlugin } from "@platejs/yjs/react";
import type { TElement } from "platejs";
import { createPlateEditor, type PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { FakeNotesDbApi } from "../db/fake-db-api";
import { NotesProvider, type SocketLike } from "./collab";
import { NotesEditorKit } from "./plugins";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";
import { readPage, writeBlocks } from "./test-y";
import { type TurnDeps, turnIntoTodo } from "./turn-into-todo";

const env = (name: string, fallback: number) =>
	Number(
		(globalThis as { process?: { env: Record<string, string> } }).process?.env[
			name
		] ?? fallback,
	);
const SEEDS = env("NEO_TURN_SEEDS", 60);
/** To repeat one seed: `NEO_TURN_FIRST=304 NEO_TURN_SEEDS=304`. */
const FIRST = env("NEO_TURN_FIRST", 1);
const STEPS = env("NEO_TURN_STEPS", 60);
vi.setConfig({ testTimeout: 30_000 + SEEDS * STEPS * 40 });

beforeEach(() => installEditorDom());

/** mulberry32: the same numbers for the same seed. */
function random(seed: number) {
	let a = seed;
	const next = () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		below: (n: number) => Math.floor(next() * n),
		chance: (p: number) => next() < p,
	};
}

const settle = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** A socket whose messages from the server wait until they are let through, in their order. */
function slow(server: FakeNotesServer) {
	const waiting: (() => void)[] = [];
	/** How many of them answer a question of this device (sync step 2). */
	let answers = 0;
	const createSocket = (url: string): SocketLike => {
		const real = server.createSocket(url);
		const deliver = real.onmessage;
		const socket: SocketLike = {
			binaryType: "arraybuffer",
			get readyState() {
				return real.readyState;
			},
			onopen: deliver as never,
			onmessage: null,
			onclose: null,
			onerror: null,
			send: (data) => real.send(data),
			close: (code) => real.close(code),
		};
		real.onopen = (event) => socket.onopen?.(event);
		real.onclose = (event) => socket.onclose?.(event);
		real.onmessage = (event) => {
			const bytes = new Uint8Array(event.data as ArrayBuffer);
			const answer = bytes[0] === 0 && bytes[1] === 1;
			if (answer) answers += 1;
			waiting.push(() => {
				if (answer) answers -= 1;
				socket.onmessage?.(event);
			});
		};
		return socket;
	};
	return {
		createSocket,
		get waiting() {
			return waiting.length;
		},
		get answering() {
			return answers > 0;
		},
		next: () => waiting.shift()?.(),
		all: () => {
			while (waiting.length > 0) waiting.shift()?.();
		},
	};
}

async function join(createSocket: (url: string) => SocketLike) {
	const ydoc = new Y.Doc();
	const awareness = new Awareness(ydoc);
	const provider = new NotesProvider({
		doc: ydoc,
		awareness,
		options: { url: "ws://panel/ws/notes/abcdefghij12", createSocket },
	});
	const editor = createPlateEditor({
		nodeId: {},
		plugins: [
			...NotesEditorKit,
			YjsPlugin.configure({
				options: { ydoc, awareness, providers: [provider as never] },
			}),
		],
		skipInitialization: true,
	}) as unknown as PlateEditor;
	return {
		editor,
		provider,
		close: () => {
			editor.getApi(YjsPlugin).yjs.destroy();
			provider.destroy();
			awareness.destroy();
		},
	};
}

const todo = (id: string, text: string) => ({
	type: "p",
	id,
	indent: 1,
	listStyleType: "todo",
	checked: false,
	children: [{ text }],
});

const seen = {
	replaced: 0,
	refused: 0,
	undone: 0,
	moved: 0,
	removed: 0,
	under: 0,
};

async function run(seed: number) {
	const rnd = random(seed);
	const server = new FakeNotesServer();
	const content = server.doc.get("content", Y.XmlText);
	writeBlocks(content, [
		{ type: "p", id: "top", children: [{ text: "[top]" }] },
		todo("a", "[a]"),
		todo("b", "[b]"),
		todo("c", "[c]"),
		// every other time the page ends with the list
		...(seed % 2
			? [{ type: "p", id: "end", children: [{ text: "[end]" }] }]
			: []),
	]);
	const link = slow(server);
	const a = await join(link.createSocket);
	const b = await join(server.createSocket);
	for (const device of [a, b]) {
		device.provider.connect();
		await settle();
		link.all();
		await settle();
		await device.editor.getApi(YjsPlugin).yjs.init({ autoConnect: false });
		await settle();
		link.all();
	}

	const db = new FakeNotesDbApi(
		{ titleName: "Name", columns: [], views: [], roles: {} },
		[],
	);
	/** Answers of the server that are not there yet. */
	const held: (() => void)[] = [];
	const deps: TurnDeps = {
		api: {
			fromList: async (input) => {
				const answer = await db.fromList(input);
				await new Promise<void>((resolve) => held.push(resolve));
				return answer;
			},
			discardList: (input) => db.discardList(input),
		},
		noteId: "abcdefghij12",
		noteTitle: "Garden",
		catchUp: async () => ((await a.provider.catchUp()) ? "ok" : "offline"),
		notify: (message) => {
			log.push(`  says: ${message}`);
			if (/nothing was replaced|not turned into/.test(message))
				seen.refused += 1;
		},
	};

	const log: string[] = [];
	/** Every piece of text the other device has typed and not deleted itself. */
	const typed = new Set(["[top]", "[a]", "[b]", "[c]"]);
	if (seed % 2) typed.add("[end]");
	/** Databases whose block the other device removed or moved. */
	const touched = new Set<string>();
	let count = 0;
	const token = () => `[${++count}]`;
	const textOf = (editor: PlateEditor, i: number) => editor.api.string([i]);
	const blocks = (editor: PlateEditor) =>
		editor.children as (TElement & { listStyleType?: string })[];

	/** What the other device does with the block of a database. */
	const otherWithBlock = (at: number) => {
		const { editor } = b;
		const id = (blocks(editor)[at] as { databaseId?: string }).databaseId ?? "";
		const choice = rnd.below(4);
		log.push(`B block ${choice} ${at}`);
		if (choice === 0) {
			touched.add(id);
			seen.removed += 1;
			editor.tf.removeNodes({ at: [at] });
		} else if (choice === 1) {
			touched.add(id);
			seen.moved += 1;
			editor.tf.moveNodes({
				at: [at],
				to: [rnd.below(blocks(editor).length)],
			});
		} else {
			const text = token();
			typed.add(text);
			seen.under += 1;
			const below = blocks(editor)[at + 1];
			if (choice === 2 && below?.type === "p")
				editor.tf.insertText(text, { at: editor.api.end([at + 1]) });
			else
				editor.tf.insertNodes(
					{ type: "p", children: [{ text }] } as TElement,
					{ at: [at + 1] },
				);
		}
		(editor as unknown as { flushLocalChanges(): void }).flushLocalChanges();
	};

	/** Something the other device does. */
	const other = () => {
		const { editor } = b;
		const block = blocks(editor).findIndex((n) => n.type === "database");
		if (block >= 0 && rnd.chance(0.7)) return otherWithBlock(block);
		const items = blocks(editor).flatMap((block, i) =>
			block.listStyleType === "todo" ? [i] : [],
		);
		const at = items[rnd.below(items.length)];
		const choice = rnd.below(6);
		log.push(`B ${choice} ${at}`);
		if (at === undefined || choice === 0) {
			const to = rnd.below(blocks(editor).length + 1);
			const text = token();
			typed.add(text);
			editor.tf.insertNodes({ type: "p", children: [{ text }] } as TElement, {
				at: [to],
			});
		} else if (choice === 1) {
			const text = token();
			typed.add(text);
			editor.tf.insertText(text, { at: editor.api.end([at]) });
		} else if (choice === 2 || choice === 3) {
			const text = token();
			typed.add(text);
			editor.tf.insertNodes(
				{
					...todo(`n${count}`, text),
					indent: choice === 3 ? 2 : 1,
				} as TElement,
				{ at: [at + 1] },
			);
		} else if (choice === 4 && items.length > 1) {
			for (const gone of textOf(editor, at).match(/\[\w+\]/g) ?? [])
				typed.delete(gone);
			editor.tf.removeNodes({ at: [at] });
		} else editor.tf.setNodes({ checked: true } as never, { at: [at] });
		(editor as unknown as { flushLocalChanges(): void }).flushLocalChanges();
	};

	let turning: Promise<void> | null = null;
	const step = async () => {
		const choice = rnd.below(12);
		if (choice < 3) {
			// not between the last answer and the change (see above)
			if (!link.answering) other();
		} else if (choice < 7) link.next();
		else if (choice === 7) held.shift()?.();
		else if (choice <= 9 && !turning) {
			const first = blocks(a.editor).findIndex(
				(block) => block.listStyleType === "todo",
			);
			if (first < 0) return;
			log.push(`A turns at ${first}`);
			turning = turnIntoTodo(a.editor, { first, last: first }, deps).then(
				() => {
					turning = null;
					if (blocks(a.editor).some((block) => block.type === "database"))
						seen.replaced += 1;
				},
			);
		} else if (!turning) {
			const redo = choice === 11;
			// (with whatever has not arrived yet still on its way)
			log.push(`A ${redo ? "redo" : "undo"}`);
			const before = blocks(a.editor).filter((n) => n.type === "database");
			if (redo) a.editor.redo();
			else a.editor.undo();
			const after = blocks(a.editor).filter((n) => n.type === "database");
			if (after.length < before.length) seen.undone += 1;
			// redo never turns the list again
			if (redo)
				expect({ seed, blocks: after.length }).toEqual({
					seed,
					blocks: before.length,
				});
		}
		await settle();
	};

	for (let i = 0; i < STEPS; i++) await step();
	while (turning || link.waiting > 0 || held.length > 0) {
		link.next();
		held.shift()?.();
		await settle();
	}

	const inputs = db.called<{ commandId: string }>("fromList");
	const kept = [...db.lists.entries()]
		.filter(([, list]) => !list.trashed)
		.map(([id]) => JSON.stringify(inputs.find((i) => i.commandId === id)));
	const page = JSON.stringify(readPage(content));
	const everywhere = page + kept.join("");
	const lost = [...typed].filter((text) => !everywhere.includes(text));
	expect({ seed, lost, log: lost.length ? log : [] }).toEqual({
		seed,
		lost: [],
		log: [],
	});
	// A database that is not in the trash is in the page, and one in the page is not in the trash, unless the other device
	// removed or moved its block.
	const shown = readPage(content)
		.filter((block) => block.type === "database")
		.map((block) => block.databaseId as string);
	const live = [...db.lists.values()]
		.filter((l) => !l.trashed)
		.map((l) => l.id);
	const astray = [
		...live.filter((id) => !shown.includes(id)),
		...shown.filter((id) => !live.includes(id)),
	].filter((id) => !touched.has(id));
	expect({ seed, astray, log: astray.length ? log : [] }).toEqual({
		seed,
		astray: [],
		log: [],
	});
	a.close();
	b.close();
}

describe("turning a list while another device types", () => {
	it("loses no text, and leaves no database that no page shows", async () => {
		for (let seed = FIRST; seed <= SEEDS; seed++) await run(seed);
		// the orders that matter did happen
		expect(seen.replaced).toBeGreaterThan(5);
		expect(seen.refused).toBeGreaterThan(5);
		expect(seen.undone).toBeGreaterThan(3);
		expect(seen.moved).toBeGreaterThan(1);
		expect(seen.removed).toBeGreaterThan(1);
		expect(seen.under).toBeGreaterThan(3);
	});
});
